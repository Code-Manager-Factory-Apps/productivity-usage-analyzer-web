'use strict';

(function () {
  const STORAGE_KEY = 'pua_sessions_v1';
  const CONSENT_KEY = 'pua_consent_v1';
  const PEER_LOG_KEY = 'pua_peers_v1';
  const IDLE_THRESHOLD_MS = 30000;
  const FOCUS_MERGE_GAP_MS = 15000;

  // =========================================================================
  // 1. Utilities & Safe DOM Helpers
  // =========================================================================

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'className') node.className = String(v);
        else if (k === 'dataset' && typeof v === 'object') {
          for (const [dk, dv] of Object.entries(v)) {
            if (dv != null) node.dataset[dk] = String(dv);
          }
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === 'disabled' || k === 'checked' || k === 'selected') {
          node[k] = Boolean(v);
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    for (const child of children) {
      if (child == null || child === false) continue;
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c != null && c !== false) {
            node.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
          }
        }
      } else {
        node.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)));
      }
    }
    return node;
  }

  function svgEl(tag, attrs, ...children) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v != null) node.setAttribute(k === 'className' ? 'class' : k, String(v));
      }
    }
    for (const c of children) {
      if (c) node.appendChild(c);
    }
    return node;
  }

  function clampInt(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.floor(n);
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.round(ms / 1000));
    if (totalSec < 60) return totalSec + 's';
    const totalMin = Math.floor(totalSec / 60);
    const hrs = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    if (hrs === 0) return mins + 'm';
    return hrs + 'h ' + String(mins).padStart(2, '0') + 'm';
  }

  function formatTime(ms) {
    if (!ms) return '--:--';
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function formatHour(ms) {
    if (ms == null) return '—';
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':00';
  }

  function formatDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function uid(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  // =========================================================================
  // 2. Data Model, Normalization, CSV/JSON Import & Sample Fixtures
  // =========================================================================

  function normalizeEvents(rawEvents) {
    if (!Array.isArray(rawEvents)) return [];
    const cleaned = [];
    for (const item of rawEvents) {
      if (!item || typeof item !== 'object') continue;
      const app = String(item.app || item.application || item.view || 'Workspace').trim() || 'Workspace';
      const activity = String(item.activity || item.task || item.category || 'focus').trim().toLowerCase() || 'focus';
      const at = Number(item.at);
      const end = Number(item.end);
      if (!Number.isFinite(at) || !Number.isFinite(end) || end <= at) continue;
      cleaned.push({
        app: app.slice(0, 80),
        activity: activity.slice(0, 60),
        at: Math.floor(at),
        end: Math.floor(end),
        keys: clampInt(item.keys),
        moves: clampInt(item.moves),
        clicks: clampInt(item.clicks)
      });
    }
    cleaned.sort((a, b) => a.at - b.at || a.end - b.end);
    // Ensure intervals are strictly disjoint
    const disjoint = [];
    let cursor = -Infinity;
    for (const ev of cleaned) {
      const start = Math.max(ev.at, cursor);
      if (ev.end <= start) continue;
      disjoint.push({
        app: ev.app,
        activity: ev.activity,
        at: start,
        end: ev.end,
        keys: ev.keys,
        moves: ev.moves,
        clicks: ev.clicks
      });
      cursor = ev.end;
    }
    return disjoint;
  }

  function normalizeSession(raw) {
    const source = raw.source === 'sample' || raw.source === 'import' || raw.source === 'live' ? raw.source : 'import';
    return {
      id: String(raw.id || uid('sess')),
      name: String(raw.name || 'Untitled Session').slice(0, 100),
      source,
      events: normalizeEvents(raw.events),
      applied: Array.isArray(raw.applied) ? raw.applied.map(String) : []
    };
  }

  function parseTimestamp(val) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val < 1e12 ? Math.floor(val * 1000) : Math.floor(val);
    }
    const str = String(val || '').trim();
    if (!str) return NaN;
    if (/^\d+(\.\d+)?$/.test(str)) {
      const num = Number(str);
      return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const parsed = Date.parse(str);
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  function parseCsvLine(line) {
    const cells = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          cells.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseLog(text, format, fileName) {
    const trimmed = String(text || '').trim();
    if (!trimmed) throw new Error('The imported file is empty.');

    let detected = format;
    if (!detected) {
      detected = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'csv';
    }

    const baseName = fileName
      ? String(fileName).replace(/\.(csv|json)$/i, '').replace(/[_-]+/g, ' ').trim()
      : 'Imported Log';

    if (detected === 'json') {
      let data;
      try {
        data = JSON.parse(trimmed);
      } catch (_) {
        throw new Error('Invalid JSON syntax in imported file.');
      }
      let rawEvents = [];
      let name = baseName;
      if (Array.isArray(data)) {
        rawEvents = data;
      } else if (data && typeof data === 'object') {
        if (Array.isArray(data.sessions) && data.sessions.length > 0) {
          const first = data.sessions[0];
          rawEvents = first.events || [];
          name = first.name || name;
        } else if (Array.isArray(data.events)) {
          rawEvents = data.events;
          name = data.name || name;
        }
      }
      const mapped = rawEvents.map((row) => {
        const at = parseTimestamp(row.at ?? row.start ?? row.timestamp ?? row.time);
        let end = parseTimestamp(row.end ?? row.stop);
        if (!Number.isFinite(end)) {
          const durMs = Number(row.durationMs ?? row.duration_ms ?? row.ms);
          const durSec = Number(row.durationSec ?? row.duration_s ?? row.duration ?? row.seconds);
          if (Number.isFinite(durMs) && durMs > 0) end = at + durMs;
          else if (Number.isFinite(durSec) && durSec > 0) end = at + durSec * 1000;
          else end = at + 60000;
        }
        return {
          app: row.app || row.application || row.view || 'Workspace',
          activity: row.activity || row.task || row.category || 'focus',
          at,
          end,
          keys: clampInt(row.keys ?? row.keystrokes),
          moves: clampInt(row.moves ?? row.mouse_moves),
          clicks: clampInt(row.clicks ?? row.mouse_clicks)
        };
      });
      const events = normalizeEvents(mapped);
      if (events.length === 0) {
        throw new Error('No valid events found in JSON (expected app, activity, at/timestamp, end/duration).');
      }
      return normalizeSession({ id: uid('imp'), name, source: 'import', events, applied: [] });
    }

    // CSV parsing
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      throw new Error('CSV must include a header row and at least one event row.');
    }
    const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9_]/g, ''));
    const idx = {
      app: headers.findIndex((h) => ['app', 'application', 'view', 'program'].includes(h)),
      activity: headers.findIndex((h) => ['activity', 'task', 'category', 'mode'].includes(h)),
      at: headers.findIndex((h) => ['at', 'start', 'timestamp', 'time', 'started_at'].includes(h)),
      end: headers.findIndex((h) => ['end', 'stop', 'ended_at'].includes(h)),
      durMs: headers.findIndex((h) => ['durationms', 'duration_ms', 'ms'].includes(h)),
      durSec: headers.findIndex((h) => ['duration', 'durationsec', 'duration_s', 'seconds', 'sec'].includes(h)),
      keys: headers.findIndex((h) => ['keys', 'keystrokes', 'key_count'].includes(h)),
      moves: headers.findIndex((h) => ['moves', 'mousemoves', 'mouse_moves'].includes(h)),
      clicks: headers.findIndex((h) => ['clicks', 'mouseclicks', 'mouse_clicks'].includes(h))
    };

    if (idx.at === -1) {
      throw new Error('CSV header must include a timestamp column (at, start, or timestamp).');
    }

    const rawRows = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      const at = parseTimestamp(cols[idx.at]);
      if (!Number.isFinite(at)) continue;
      let end = idx.end !== -1 ? parseTimestamp(cols[idx.end]) : NaN;
      if (!Number.isFinite(end) && idx.durMs !== -1) {
        const ms = Number(cols[idx.durMs]);
        if (Number.isFinite(ms) && ms > 0) end = at + ms;
      }
      if (!Number.isFinite(end) && idx.durSec !== -1) {
        const s = Number(cols[idx.durSec]);
        if (Number.isFinite(s) && s > 0) end = at + s * 1000;
      }
      rawRows.push({
        app: idx.app !== -1 ? cols[idx.app] : 'Workspace',
        activity: idx.activity !== -1 ? cols[idx.activity] : 'focus',
        at,
        end,
        keys: idx.keys !== -1 ? clampInt(cols[idx.keys]) : 0,
        moves: idx.moves !== -1 ? clampInt(cols[idx.moves]) : 0,
        clicks: idx.clicks !== -1 ? clampInt(cols[idx.clicks]) : 0
      });
    }

    // Infer missing end from next row or default 60s
    rawRows.sort((a, b) => a.at - b.at);
    for (let i = 0; i < rawRows.length; i++) {
      if (!Number.isFinite(rawRows[i].end)) {
        const nextAt = i + 1 < rawRows.length ? rawRows[i + 1].at : NaN;
        rawRows[i].end = Number.isFinite(nextAt) && nextAt > rawRows[i].at ? nextAt : rawRows[i].at + 60000;
      }
    }

    const events = normalizeEvents(rawRows);
    if (events.length === 0) {
      throw new Error('No valid rows could be parsed from the CSV file.');
    }
    return normalizeSession({ id: uid('imp'), name: baseName, source: 'import', events, applied: [] });
  }

  function samples(now) {
    const baseNow = Number.isFinite(now) ? now : Date.now();
    // Anchor to a clean local daytime schedule so peak/fragmented hours read clearly
    const today = new Date(baseNow);
    today.setMinutes(0, 0, 0);
    const day0 = today.getTime();
    const hour = 3600000;
    const min = 60000;

    // Older session 1 (2 days ago): higher fragmentation, before applying hacks
    const d2 = day0 - 48 * hour;
    const s1Events = [
      { app: 'Focus Notes', activity: 'writing', at: d2 - 5 * hour, end: d2 - 4 * hour - 30 * min, keys: 1420, moves: 210, clicks: 38 },
      { app: 'Focus Notes', activity: 'idle', at: d2 - 4 * hour - 30 * min, end: d2 - 4 * hour - 28 * min, keys: 0, moves: 0, clicks: 0 },
      { app: 'Data Sheet', activity: 'spreadsheet', at: d2 - 4 * hour - 28 * min, end: d2 - 4 * hour, keys: 320, moves: 480, clicks: 145 },
      { app: 'Inbox Desk', activity: 'triage', at: d2 - 4 * hour, end: d2 - 3 * hour - 45 * min, keys: 410, moves: 190, clicks: 64 },
      { app: 'Code Bench', activity: 'coding', at: d2 - 3 * hour - 45 * min, end: d2 - 3 * hour - 10 * min, keys: 1890, moves: 160, clicks: 29 }
    ];

    // Older session 2 (1 day ago): moderate improvement
    const d1 = day0 - 24 * hour;
    const s2Events = [
      { app: 'Code Bench', activity: 'coding', at: d1 - 6 * hour, end: d1 - 5 * hour - 12 * min, keys: 2350, moves: 180, clicks: 34 },
      { app: 'Code Bench', activity: 'idle', at: d1 - 5 * hour - 12 * min, end: d1 - 5 * hour - 10 * min, keys: 0, moves: 0, clicks: 0 },
      { app: 'Reading Room', activity: 'research', at: d1 - 5 * hour - 10 * min, end: d1 - 4 * hour - 30 * min, keys: 290, moves: 340, clicks: 82 },
      { app: 'Focus Notes', activity: 'writing', at: d1 - 4 * hour - 30 * min, end: d1 - 3 * hour - 50 * min, keys: 1680, moves: 140, clicks: 31 }
    ];

    // Newest sample session: satisfies all Sample Fixture Agreement requirements:
    // 1) >=20 alternating transitions between two named apps in 45 min
    // 2) >=120 clicks in one activity
    // 3) >=3 idle gaps >=90s
    // 4) Separate 40 min uninterrupted block
    const s3Base = day0 - 3 * hour; // e.g., 3 hours before current hour
    const s3Events = [];
    let t = s3Base;

    // Block A: 40 min uninterrupted deep coding block
    s3Events.push({
      app: 'Code Bench',
      activity: 'coding',
      at: t,
      end: t + 40 * min,
      keys: 2480,
      moves: 195,
      clicks: 36
    });
    t += 40 * min;

    // Idle gap #1 (105s >= 90s)
    s3Events.push({ app: 'Code Bench', activity: 'idle', at: t, end: t + 105 * 1000, keys: 0, moves: 0, clicks: 0 });
    t += 105 * 1000;

    // Block B: 20 min research in Reading Room
    s3Events.push({
      app: 'Reading Room',
      activity: 'research',
      at: t,
      end: t + 20 * min,
      keys: 340,
      moves: 410,
      clicks: 74
    });
    t += 20 * min;

    // Idle gap #2 (120s >= 90s)
    s3Events.push({ app: 'Reading Room', activity: 'idle', at: t, end: t + 120 * 1000, keys: 0, moves: 0, clicks: 0 });
    t += 120 * 1000;

    // Block C: 24 alternating transitions between Focus Notes and Data Sheet inside 45 min
    // (24 * 1.75 min = 42 min) + accumulates >=120 clicks in Data Sheet ('spreadsheet')
    for (let i = 0; i < 24; i++) {
      const isSheet = i % 2 === 1;
      const dur = 105 * 1000; // 1m 45s each
      s3Events.push({
        app: isSheet ? 'Data Sheet' : 'Focus Notes',
        activity: isSheet ? 'spreadsheet' : 'writing',
        at: t,
        end: t + dur,
        keys: isSheet ? 38 : 115,
        moves: isSheet ? 44 : 18,
        clicks: isSheet ? 14 : 4 // 12 * 14 = 168 clicks in Data Sheet spreadsheet
      });
      t += dur;
    }

    // Idle gap #3 (150s >= 90s)
    s3Events.push({ app: 'Data Sheet', activity: 'idle', at: t, end: t + 150 * 1000, keys: 0, moves: 0, clicks: 0 });
    t += 150 * 1000;

    // Block D: 22 min wrap-up writing in Focus Notes
    s3Events.push({
      app: 'Focus Notes',
      activity: 'writing',
      at: t,
      end: t + 22 * min,
      keys: 1120,
      moves: 130,
      clicks: 28
    });

    return [
      normalizeSession({
        id: 'sample_day_1',
        name: 'Sample — Baseline Triage',
        source: 'sample',
        events: s1Events,
        applied: []
      }),
      normalizeSession({
        id: 'sample_day_2',
        name: 'Sample — Deep Work Day',
        source: 'sample',
        events: s2Events,
        applied: ['hack_split_screen']
      }),
      normalizeSession({
        id: 'sample_newest',
        name: 'Sample — Afternoon Focus & Analysis',
        source: 'sample',
        events: s3Events,
        applied: []
      })
    ];
  }

  const Store = {
    list() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.map(normalizeSession);
      } catch (_) {
        return [];
      }
    },
    saveAll(sessions) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions));
      } catch (_) {
        // Ignore quota errors gracefully
      }
    },
    put(session) {
      const norm = normalizeSession(session);
      const all = this.list();
      const idx = all.findIndex((s) => s.id === norm.id);
      if (idx >= 0) all[idx] = norm;
      else all.push(norm);
      this.saveAll(all);
      return all;
    },
    remove(id) {
      const all = this.list().filter((s) => s.id !== id);
      this.saveAll(all);
      return all;
    },
    clearAll() {
      try {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(CONSENT_KEY);
        localStorage.removeItem(PEER_LOG_KEY);
      } catch (_) {
        // Ignore
      }
    },
    hasConsent() {
      try {
        return localStorage.getItem(CONSENT_KEY) === 'yes';
      } catch (_) {
        return false;
      }
    },
    setConsent(yes) {
      try {
        localStorage.setItem(CONSENT_KEY, yes ? 'yes' : 'no');
      } catch (_) {
        // Ignore
      }
    }
  };

  // =========================================================================
  // 3. Analysis Engine & Evidence-Tied Productivity Hacks
  // =========================================================================

  function floorHour(ms) {
    const d = new Date(ms);
    d.setMinutes(0, 0, 0);
    return d.getTime();
  }

  function analyze(session) {
    const events = session && Array.isArray(session.events) ? session.events : [];
    const name = session && session.name ? session.name : 'Empty Session';

    if (events.length === 0) {
      return {
        name,
        start: 0,
        end: 0,
        activeMs: 0,
        idleMs: 0,
        awayMs: 0,
        idleCount: 0,
        longestIdleMs: 0,
        switches: 0,
        perHour: 0,
        focus: [],
        hours: [],
        peak: null,
        fragmented: null,
        activities: [],
        hacks: []
      };
    }

    const start = events[0].at;
    const end = events[events.length - 1].end;

    let activeMs = 0;
    let idleMs = 0;
    let awayMs = 0;
    let idleCount = 0;
    let longestIdleMs = 0;
    let switches = 0;

    const activityMap = new Map();
    const hourMap = new Map();
    const focusBlocks = [];
    const pairCounts = new Map();
    const activeEvents = [];
    const longIdleGaps = [];

    function getHourBucket(atMs) {
      const h = floorHour(atMs);
      let b = hourMap.get(h);
      if (!b) {
        b = { at: h, activeMs: 0, switches: 0, idleMs: 0 };
        hourMap.set(h, b);
      }
      return b;
    }

    let prevActive = null;
    let curFocus = null;

    for (const ev of events) {
      const dur = ev.end - ev.at;
      if (dur <= 0) continue;

      if (ev.activity === 'idle' || ev.activity === 'away') {
        if (ev.activity === 'idle') idleMs += dur;
        else awayMs += dur;
        idleCount++;
        if (dur > longestIdleMs) longestIdleMs = dur;
        if (dur >= 90000) longIdleGaps.push({ at: ev.at, end: ev.end, dur });

        // Attribute idle to hour(s)
        let cursor = ev.at;
        while (cursor < ev.end) {
          const hStart = floorHour(cursor);
          const hEnd = hStart + 3600000;
          const slice = Math.min(ev.end, hEnd) - cursor;
          getHourBucket(cursor).idleMs += slice;
          cursor = Math.min(ev.end, hEnd);
        }
        // Idle breaks a focus block
        if (curFocus) {
          focusBlocks.push(curFocus);
          curFocus = null;
        }
        continue;
      }

      // Active event
      activeMs += dur;
      activeEvents.push(ev);

      const actKey = ev.app + '\u0000' + ev.activity;
      let actAgg = activityMap.get(actKey);
      if (!actAgg) {
        actAgg = { app: ev.app, activity: ev.activity, ms: 0, keys: 0, moves: 0, clicks: 0 };
        activityMap.set(actKey, actAgg);
      }
      actAgg.ms += dur;
      actAgg.keys += ev.keys;
      actAgg.moves += ev.moves;
      actAgg.clicks += ev.clicks;

      // Attribute activeMs to hour buckets
      let cursor = ev.at;
      while (cursor < ev.end) {
        const hStart = floorHour(cursor);
        const hEnd = hStart + 3600000;
        const slice = Math.min(ev.end, hEnd) - cursor;
        getHourBucket(cursor).activeMs += slice;
        cursor = Math.min(ev.end, hEnd);
      }

      // Track switches between distinct apps
      if (prevActive && prevActive.app !== ev.app) {
        switches++;
        getHourBucket(ev.at).switches += 1;
        const pair = [prevActive.app, ev.app].sort();
        const pk = pair[0] + '\u0000' + pair[1];
        const existing = pairCounts.get(pk) || { a: pair[0], b: pair[1], count: 0, firstAt: ev.at, lastAt: ev.end };
        existing.count++;
        existing.lastAt = ev.end;
        pairCounts.set(pk, existing);
      }

      // Track contiguous same-app focus blocks
      if (curFocus && curFocus.app === ev.app && ev.at - curFocus.end <= FOCUS_MERGE_GAP_MS) {
        curFocus.end = ev.end;
      } else {
        if (curFocus) focusBlocks.push(curFocus);
        curFocus = { app: ev.app, start: ev.at, end: ev.end };
      }

      prevActive = ev;
    }

    if (curFocus) focusBlocks.push(curFocus);

    focusBlocks.sort((a, b) => (b.end - b.start) - (a.end - a.start));
    const focus = focusBlocks.slice(0, 6);

    const hours = Array.from(hourMap.values()).sort((a, b) => a.at - b.at);
    const perHour = activeMs > 0 ? Math.round((switches / (activeMs / 3600000)) * 10) / 10 : 0;

    let peak = null;
    let maxActiveHour = 0;
    for (const h of hours) {
      if (h.activeMs > maxActiveHour) {
        maxActiveHour = h.activeMs;
        peak = h.at;
      }
    }

    let fragmented = null;
    let maxFragScore = 0;
    for (const h of hours) {
      if (h.switches >= 3 && h.activeMs > 0) {
        const rate = h.switches / (h.activeMs / 3600000);
        if (rate > maxFragScore) {
          maxFragScore = rate;
          fragmented = h.at;
        }
      }
    }

    const activities = Array.from(activityMap.values()).sort((a, b) => b.ms - a.ms);

    const hacks = buildHacks({
      activeMs,
      idleMs,
      awayMs,
      idleCount,
      longestIdleMs,
      switches,
      perHour,
      focus,
      hours,
      peak,
      fragmented,
      activities,
      pairCounts,
      longIdleGaps,
      activeEvents
    });

    return {
      name,
      start,
      end,
      activeMs,
      idleMs,
      awayMs,
      idleCount,
      longestIdleMs,
      switches,
      perHour,
      focus,
      hours,
      peak,
      fragmented,
      activities,
      hacks
    };
  }

  function buildHacks(m) {
    const hacks = [];

    // 1. Rapid alternating app switching -> split-screen habit/automation
    const topPair = Array.from(m.pairCounts.values()).sort((a, b) => b.count - a.count)[0];
    if (topPair && topPair.count >= 4) {
      const spanMin = Math.max(1, Math.round((topPair.lastAt - topPair.firstAt) / 60000));
      const savedSec = Math.min(1800, Math.round(topPair.count * 12));
      hacks.push({
        id: 'hack_split_screen',
        kind: 'habit',
        title: `Pin ${topPair.a} & ${topPair.b} side-by-side`,
        evidence: `You alternated between ${topPair.a} and ${topPair.b} ${topPair.count}× within ${spanMin} min (${formatTime(topPair.firstAt)}–${formatTime(topPair.lastAt)}).`,
        fix: `Use split-screen / dual-pane view for ${topPair.a} and ${topPair.b} during cross-referencing blocks so you stop alt-tabbing.`,
        savedSec,
        basis: `${topPair.count} switches × ~12s context-reload overhead`
      });
    }

    // 2. Mouse-heavy activity -> keyboard shortcuts
    const clickHeavy = m.activities
      .filter((a) => a.clicks >= 35)
      .sort((a, b) => b.clicks - a.clicks)[0];
    if (clickHeavy) {
      const mins = Math.max(1, Math.round(clickHeavy.ms / 60000));
      const cpm = (clickHeavy.clicks / mins).toFixed(1);
      const savedSec = Math.min(1500, Math.round(clickHeavy.clicks * 1.8));
      hacks.push({
        id: 'hack_shortcuts_' + clickHeavy.activity.replace(/[^a-z0-9]/g, '_'),
        kind: 'shortcut',
        title: `Replace repetitive ${clickHeavy.activity} clicks with 3 hotkeys`,
        evidence: `${clickHeavy.app} (${clickHeavy.activity}) logged ${clickHeavy.clicks} clicks over ${mins} min (${cpm} clicks/min).`,
        fix: `Bind keyboard shortcuts for navigation, selection, and save/confirm in ${clickHeavy.app} to cut pointer travel in half.`,
        savedSec,
        basis: `${clickHeavy.clicks} clicks × ~1.8s saved per shortcut substitution`
      });
    }

    // 3. Frequent idle gaps >= 90s -> structured focus/break cadence
    if (m.longIdleGaps.length >= 2) {
      const totalIdleSec = Math.round(m.longIdleGaps.reduce((s, g) => s + g.dur, 0) / 1000);
      const longestSec = Math.round(m.longestIdleMs / 1000);
      hacks.push({
        id: 'hack_idle_batching',
        kind: 'habit',
        title: 'Batch micro-breaks into a 45/10 focus rhythm',
        evidence: `Detected ${m.longIdleGaps.length} unplanned idle gaps ≥90s (longest ${longestSec}s, ${Math.round(totalIdleSec / 60)}m total drift).`,
        fix: 'Commit to a 45-minute timer with a deliberate 10-minute off-screen break instead of drifting mid-task.',
        savedSec: Math.min(1200, Math.round(totalIdleSec * 0.5)),
        basis: `50% of ${totalIdleSec}s unplanned idle drift recovered`
      });
    }

    // 4. High fragmentation hour -> notification/triage batching
    if (m.fragmented !== null) {
      const fh = m.hours.find((h) => h.at === m.fragmented);
      if (fh && fh.switches >= 3) {
        const activeMin = Math.max(1, Math.round(fh.activeMs / 60000));
        const rate = Math.round((fh.switches / (fh.activeMs / 3600000)) * 10) / 10;
        hacks.push({
          id: 'hack_fragmented_hour',
          kind: 'automation',
          title: `Auto-mute alerts during ${formatHour(fh.at)}–${formatHour(fh.at + 3600000)}`,
          evidence: `${formatHour(fh.at)} was your most fragmented hour: ${fh.switches} switches in ${activeMin}m (${rate}×/hr).`,
          fix: 'Schedule a recurring Focus/Do-Not-Disturb rule before this window and batch quick checks at the top of the next hour.',
          savedSec: Math.min(1400, fh.switches * 15),
          basis: `${fh.switches} fragmented switches × ~15s recovery cost`
        });
      }
    }

    // 5. Short burst automation / snippet template
    const shortBursts = m.activeEvents.filter((e) => (e.end - e.at) <= 150000);
    if (shortBursts.length >= 6) {
      const apps = Array.from(new Set(shortBursts.map((e) => e.app))).slice(0, 2).join(' & ');
      hacks.push({
        id: 'hack_snippet_automation',
        kind: 'automation',
        title: `Template repetitive short-burst entries (${apps})`,
        evidence: `${shortBursts.length} active segments lasted ≤2.5 min each, indicating frequent small lookups or manual transfers.`,
        fix: 'Create a reusable text snippet, quick-capture template, or CSV macro for the fields you re-enter most often.',
        savedSec: Math.min(1200, shortBursts.length * 18),
        basis: `${shortBursts.length} micro-segments × ~18s saved via template`
      });
    }

    // 6. Protect peak hour with longest focus block
    if (m.peak !== null && m.focus.length > 0) {
      const best = m.focus[0];
      const bestMin = Math.round((best.end - best.start) / 60000);
      if (bestMin >= 15) {
        hacks.push({
          id: 'hack_peak_protection',
          kind: 'habit',
          title: `Reserve ${formatHour(m.peak)} for ${best.app} deep work`,
          evidence: `Your peak output hour was ${formatHour(m.peak)}, anchored by a ${bestMin}m uninterrupted block in ${best.app}.`,
          fix: `Calendar-block ${formatHour(m.peak)}–${formatHour(m.peak + 3600000)} for your single hardest task before opening secondary tools.`,
          savedSec: Math.min(1500, Math.round(bestMin * 12)),
          basis: `Protecting ${bestMin}m deep-work cadence at peak hour`
        });
      }
    }

    // Sort highest estimated time saved first
    hacks.sort((a, b) => b.savedSec - a.savedSec);
    return hacks;
  }

  // =========================================================================
  // 4. Export Report (Self-Contained Printable HTML)
  // =========================================================================

  function exportReport(report) {
    if (!report) return;
    const hacksHtml = report.hacks.length
      ? report.hacks.map((h) => `
        <div class="card">
          <div class="badge">${escapeHtml(h.kind)} · ~${Math.max(1, Math.round(h.savedSec / 60))}m saved</div>
          <h3>${escapeHtml(h.title)}</h3>
          <p><strong>Evidence:</strong> ${escapeHtml(h.evidence)}</p>
          <p><strong>Fix:</strong> ${escapeHtml(h.fix)}</p>
        </div>`).join('')
      : '<p>No hacks triggered for this session.</p>';

    const actRows = report.activities.map((a) => `
      <tr>
        <td>${escapeHtml(a.app)}</td>
        <td>${escapeHtml(a.activity)}</td>
        <td>${escapeHtml(formatDuration(a.ms))}</td>
        <td>${a.keys}</td>
        <td>${a.moves}</td>
        <td>${a.clicks}</td>
      </tr>`).join('');

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(report.name)} — Productivity Report</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; color: #172e2b; background: #f5f6f1; margin: 0; padding: 32px; line-height: 1.5; }
  .wrap { max-width: 860px; margin: 0 auto; background: #fff; padding: 32px; border-radius: 16px; border: 1px solid #dce4df; }
  h1 { margin: 0 0 4px; font-size: 24px; }
  .muted { color: #526763; font-size: 14px; margin-bottom: 24px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .kpi { border: 1px solid #dce4df; border-radius: 12px; padding: 12px; }
  .kpi .label { font-size: 12px; color: #526763; text-transform: uppercase; letter-spacing: .04em; }
  .kpi .val { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .card { border: 1px solid #dce4df; border-radius: 12px; padding: 14px; margin-bottom: 12px; }
  .badge { display: inline-block; font-size: 12px; font-weight: 600; color: #006958; background: #e6f2ef; padding: 2px 8px; border-radius: 999px; margin-bottom: 6px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #dce4df; font-size: 14px; }
  @media print { body { background: #fff; padding: 0; } .wrap { border: none; padding: 0; } }
</style>
</head>
<body>
  <div class="wrap">
    <h1>${escapeHtml(report.name)}</h1>
    <div class="muted">${escapeHtml(formatDate(report.start))} · ${escapeHtml(formatTime(report.start))}–${escapeHtml(formatTime(report.end))} · Generated locally (no cloud)</div>
    <div class="kpis">
      <div class="kpi"><div class="label">Active Time</div><div class="val">${escapeHtml(formatDuration(report.activeMs))}</div></div>
      <div class="kpi"><div class="label">Switches / Hr</div><div class="val">${report.perHour}/hr (${report.switches})</div></div>
      <div class="kpi"><div class="label">Longest Focus</div><div class="val">${report.focus[0] ? escapeHtml(formatDuration(report.focus[0].end - report.focus[0].start)) : '0m'}</div></div>
      <div class="kpi"><div class="label">Idle / Away</div><div class="val">${escapeHtml(formatDuration(report.idleMs + report.awayMs))} (${report.idleCount})</div></div>
    </div>
    <h2>Evidence-Tied Productivity Hacks</h2>
    ${hacksHtml}
    <h2>Activity Breakdown</h2>
    <table>
      <thead><tr><th>App</th><th>Activity</th><th>Time</th><th>Keys</th><th>Moves</th><th>Clicks</th></tr></thead>
      <tbody>${actRows}</tbody>
    </table>
  </div>
</body>
</html>`;

    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeSlug = report.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'report';
    a.href = url;
    a.download = `productivity-${safeSlug}.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // =========================================================================
  // 5. Compact QR Code Encoder + Canvas Renderer & WebRTC P2P Hub
  // =========================================================================

  // Minimal Byte-mode QR Code generator (Versions 1..40, ECC Level L)
  const QR = (function () {
    const EXP = new Uint8Array(512);
    const LOG = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

    function gfMul(a, b) {
      return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
    }

    function rsPoly(ecLen) {
      let poly = [1];
      for (let i = 0; i < ecLen; i++) {
        const next = new Array(poly.length + 1).fill(0);
        for (let j = 0; j < poly.length; j++) {
          next[j] ^= poly[j];
          next[j + 1] ^= gfMul(poly[j], EXP[i]);
        }
        poly = next;
      }
      return poly;
    }

    function rsEncode(data, ecLen) {
      const gen = rsPoly(ecLen);
      const res = new Uint8Array(data.length + ecLen);
      res.set(data);
      for (let i = 0; i < data.length; i++) {
        const coef = res[i];
        if (coef !== 0) {
          for (let j = 0; j < gen.length; j++) {
            res[i + j] ^= gfMul(gen[j], coef);
          }
        }
      }
      return res.slice(data.length);
    }

    // [version, totalDataCodewords, ecPerBlock, blocksGroup1, dataPerBlock1, blocksGroup2, dataPerBlock2]
    const SPECS = [
      [1, 19, 7, 1, 19, 0, 0],
      [2, 34, 10, 1, 34, 0, 0],
      [3, 55, 15, 1, 55, 0, 0],
      [4, 80, 20, 1, 80, 0, 0],
      [5, 108, 26, 1, 108, 0, 0],
      [6, 136, 18, 2, 68, 0, 0],
      [7, 156, 20, 2, 78, 0, 0],
      [8, 194, 24, 2, 97, 0, 0],
      [9, 232, 30, 2, 116, 0, 0],
      [10, 274, 18, 2, 68, 2, 69],
      [11, 324, 20, 4, 81, 0, 0],
      [12, 370, 24, 2, 92, 2, 93],
      [13, 428, 26, 4, 107, 0, 0],
      [14, 461, 30, 3, 115, 1, 116],
      [15, 523, 22, 5, 87, 1, 88],
      [16, 589, 24, 5, 98, 1, 99],
      [17, 647, 28, 1, 107, 5, 108],
      [18, 721, 30, 5, 120, 1, 121],
      [19, 795, 28, 3, 113, 4, 114],
      [20, 861, 28, 3, 107, 5, 108],
      [21, 932, 28, 4, 116, 4, 117],
      [22, 1006, 28, 2, 111, 7, 112],
      [23, 1094, 30, 4, 121, 5, 122],
      [24, 1174, 30, 6, 117, 4, 118],
      [25, 1276, 26, 8, 106, 4, 107],
      [26, 1370, 28, 10, 114, 2, 115],
      [27, 1468, 30, 8, 122, 4, 123],
      [28, 1531, 30, 3, 117, 10, 118],
      [29, 1631, 30, 7, 116, 7, 117],
      [30, 1735, 30, 5, 115, 10, 116],
      [31, 1843, 30, 13, 115, 3, 116],
      [32, 1955, 30, 17, 115, 0, 0],
      [33, 2071, 30, 17, 115, 1, 116],
      [34, 2191, 30, 13, 115, 6, 116],
      [35, 2306, 30, 12, 121, 7, 122],
      [36, 2434, 30, 6, 121, 14, 122],
      [37, 2566, 30, 17, 122, 4, 123],
      [38, 2702, 30, 4, 122, 18, 123],
      [39, 2812, 30, 20, 117, 4, 118],
      [40, 2956, 30, 19, 118, 6, 119]
    ];

    const ALIGN_POS = {
      1: [],
      2: [6, 18],
      3: [6, 22],
      4: [6, 26],
      5: [6, 30],
      6: [6, 34],
      7: [6, 22, 38],
      8: [6, 24, 42],
      9: [6, 26, 46],
      10: [6, 28, 50],
      11: [6, 30, 54],
      12: [6, 32, 58],
      13: [6, 34, 62],
      14: [6, 26, 46, 66],
      15: [6, 26, 48, 70],
      16: [6, 26, 50, 74],
      17: [6, 30, 54, 78],
      18: [6, 30, 56, 82],
      19: [6, 30, 58, 86],
      20: [6, 34, 62, 90],
      21: [6, 28, 50, 72, 94],
      22: [6, 26, 50, 74, 98],
      23: [6, 30, 54, 78, 102],
      24: [6, 28, 54, 80, 106],
      25: [6, 32, 58, 84, 110],
      26: [6, 30, 58, 86, 114],
      27: [6, 34, 62, 90, 118],
      28: [6, 26, 50, 74, 98, 122],
      29: [6, 30, 54, 78, 102, 126],
      30: [6, 26, 52, 78, 104, 130],
      31: [6, 30, 56, 82, 108, 134],
      32: [6, 34, 60, 86, 112, 138],
      33: [6, 30, 58, 86, 114, 142],
      34: [6, 34, 62, 90, 118, 146],
      35: [6, 30, 54, 78, 102, 126, 150],
      36: [6, 24, 50, 76, 102, 128, 154],
      37: [6, 28, 54, 80, 106, 132, 158],
      38: [6, 32, 58, 84, 110, 136, 162],
      39: [6, 26, 54, 82, 110, 138, 166],
      40: [6, 30, 58, 86, 114, 142, 170]
    };

    function encode(text) {
      const bytes = new TextEncoder().encode(text);
      let spec = null;
      for (const s of SPECS) {
        const lenBits = s[0] < 10 ? 8 : 16;
        const capBytes = Math.floor((s[1] * 8 - 4 - lenBits) / 8);
        if (bytes.length <= capBytes) {
          spec = s;
          break;
        }
      }
      if (!spec) return null;

      const [ver, totalData, ecLen, b1, d1, b2, d2] = spec;
      const bits = [];
      const pushBits = (val, n) => {
        for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1);
      };

      pushBits(0b0100, 4); // Byte mode
      pushBits(bytes.length, ver < 10 ? 8 : 16);
      for (const b of bytes) pushBits(b, 8);
      for (let i = 0; i < 4 && bits.length < totalData * 8; i++) bits.push(0);
      while (bits.length % 8 !== 0) bits.push(0);

      const data = new Uint8Array(totalData);
      for (let i = 0; i < bits.length; i += 8) {
        let v = 0;
        for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
        data[i >> 3] = v;
      }
      const pad = [0xec, 0x11];
      for (let i = bits.length >> 3, p = 0; i < totalData; i++, p ^= 1) {
        data[i] = pad[p];
      }

      // Split into blocks & compute ECC
      const blocks = [];
      const ecs = [];
      let off = 0;
      for (let i = 0; i < b1; i++) {
        const blk = data.slice(off, off + d1);
        blocks.push(blk);
        ecs.push(rsEncode(blk, ecLen));
        off += d1;
      }
      for (let i = 0; i < b2; i++) {
        const blk = data.slice(off, off + d2);
        blocks.push(blk);
        ecs.push(rsEncode(blk, ecLen));
        off += d2;
      }

      const interleaved = [];
      const maxD = Math.max(d1, d2);
      for (let i = 0; i < maxD; i++) {
        for (const blk of blocks) if (i < blk.length) interleaved.push(blk[i]);
      }
      for (let i = 0; i < ecLen; i++) {
        for (const ec of ecs) interleaved.push(ec[i]);
      }

      const size = ver * 4 + 17;
      const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
      const reserved = Array.from({ length: size }, () => new Uint8Array(size));

      function setMod(r, c, val, res) {
        if (r < 0 || c < 0 || r >= size || c >= size) return;
        grid[r][c] = val ? 1 : 0;
        if (res) reserved[r][c] = 1;
      }

      function finder(r0, c0) {
        for (let dr = -1; dr <= 7; dr++) {
          for (let dc = -1; dc <= 7; dc++) {
            const r = r0 + dr;
            const c = c0 + dc;
            if (r < 0 || c < 0 || r >= size || c >= size) continue;
            const on =
              dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
              (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
            setMod(r, c, on, true);
          }
        }
      }

      finder(0, 0);
      finder(0, size - 7);
      finder(size - 7, 0);

      for (let i = 8; i < size - 8; i++) {
        setMod(6, i, i % 2 === 0, true);
        setMod(i, 6, i % 2 === 0, true);
      }

      const ap = ALIGN_POS[ver] || [];
      for (const r of ap) {
        for (const c of ap) {
          if ((r === 6 && (c === 6 || c === size - 7)) || (r === size - 7 && c === 6)) continue;
          for (let dr = -2; dr <= 2; dr++) {
            for (let dc = -2; dc <= 2; dc++) {
              setMod(r + dr, c + dc, Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0), true);
            }
          }
        }
      }

      // Format & version reserve
      for (let i = 0; i < 9; i++) {
        if (i !== 6) {
          reserved[8][i] = 1;
          reserved[i][8] = 1;
        }
      }
      for (let i = 0; i < 8; i++) {
        reserved[8][size - 1 - i] = 1;
        reserved[size - 1 - i][8] = 1;
      }
      setMod(size - 8, 8, 1, true);
      if (ver >= 7) {
        for (let i = 0; i < 6; i++) {
          for (let j = 0; j < 3; j++) {
            reserved[i][size - 11 + j] = 1;
            reserved[size - 11 + j][i] = 1;
          }
        }
      }

      // Place data bits (mask 0: (r + c) % 2 === 0)
      const allBits = [];
      for (const b of interleaved) {
        for (let i = 7; i >= 0; i--) allBits.push((b >> i) & 1);
      }
      let bi = 0;
      let dir = -1;
      for (let c = size - 1; c > 0; c -= 2) {
        if (c === 6) c--;
        for (let r = dir === -1 ? size - 1 : 0; r >= 0 && r < size; r += dir) {
          for (let dc = 0; dc < 2; dc++) {
            const cc = c - dc;
            if (reserved[r][cc]) continue;
            const bit = bi < allBits.length ? allBits[bi++] : 0;
            grid[r][cc] = bit ^ (((r + cc) % 2 === 0) ? 1 : 0);
          }
        }
        dir = -dir;
      }

      // Format info for ECC L (01) + Mask 0 (000) -> 0x77c4 (15-bit BCH + mask 0x5412)
      const fmt = 0x77c4;
      for (let i = 0; i < 15; i++) {
        const bit = (fmt >> i) & 1;
        if (i < 6) grid[i][8] = bit;
        else if (i < 8) grid[i + 1][8] = bit;
        else grid[size - 15 + i][8] = bit;

        if (i < 8) grid[8][size - 1 - i] = bit;
        else if (i < 9) grid[8][15 - i] = bit;
        else grid[8][14 - i] = bit;
      }

      // Version info for ver >= 7
      if (ver >= 7) {
        let vInfo = ver << 12;
        let rem = vInfo;
        for (let i = 17; i >= 12; i--) {
          if (rem & (1 << i)) rem ^= 0x1f25 << (i - 12);
        }
        vInfo |= rem;
        for (let i = 0; i < 18; i++) {
          const bit = (vInfo >> i) & 1;
          const r = Math.floor(i / 3);
          const c = size - 11 + (i % 3);
          grid[r][c] = bit;
          grid[c][r] = bit;
        }
      }

      return grid;
    }

    function draw(canvas, text) {
      if (!canvas) return false;
      const ctx2d = canvas.getContext('2d');
      const grid = encode(text);
      if (!grid) {
        canvas.width = 220;
        canvas.height = 60;
        ctx2d.fillStyle = '#f5f6f1';
        ctx2d.fillRect(0, 0, 220, 60);
        ctx2d.fillStyle = '#172e2b';
        ctx2d.font = '12px system-ui, sans-serif';
        ctx2d.fillText('Token too long for QR — copy code', 10, 34);
        return false;
      }
      const size = grid.length;
      const quiet = 4;
      const total = size + quiet * 2;
      const scale = Math.max(4, Math.floor(480 / total));
      const dim = total * scale;
      canvas.width = dim;
      canvas.height = dim;
      ctx2d.fillStyle = '#ffffff';
      ctx2d.fillRect(0, 0, dim, dim);
      ctx2d.fillStyle = '#172e2b';
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (grid[r][c] === 1) {
            ctx2d.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
          }
        }
      }
      return true;
    }

    return { draw };
  })();

  function encodeToken(obj) {
    const json = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return 'PUA1:' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function decodeToken(token) {
    const t = String(token || '').trim();
    if (!t.startsWith('PUA1:')) throw new Error('Invalid room code format (expected PUA1:...).');
    const b64 = t.slice(5).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function validReport(r) {
    const numeric = (obj, ...fields) => fields.every(k => Number.isFinite(obj?.[k]) && obj[k] >= 0);
    const strings = (obj, ...fields) => fields.every(k => typeof obj?.[k] === 'string');
    const rows = (items, check) => Array.isArray(items) && items.length <= 10000 && items.every(check);
    return strings(r, 'name') && !('events' in r) &&
      numeric(r, 'start', 'end', 'activeMs', 'idleMs', 'awayMs', 'idleCount', 'switches', 'perHour') &&
      r.end >= r.start && [r.peak, r.fragmented].every(v => v === null || Number.isFinite(v)) &&
      rows(r.focus, f => strings(f, 'app') && numeric(f, 'start', 'end') && f.end >= f.start) &&
      rows(r.activities, a => strings(a, 'app', 'activity') && numeric(a, 'ms', 'keys', 'moves', 'clicks') && a.ms > 0) &&
      rows(r.hours, h => numeric(h, 'at', 'activeMs', 'idleMs', 'switches')) &&
      rows(r.hacks, h => strings(h, 'id', 'kind', 'title', 'evidence', 'fix', 'basis') && numeric(h, 'savedSec'));
  }

  function createShareHub(onChange, onReport) {
    const peers = new Map();
    // Only remember device labels and IDs. A reload requires a new handshake.
    try {
      const log = JSON.parse(localStorage.getItem(PEER_LOG_KEY) || '[]');
      for (const { id, label } of log) {
        if (typeof id === 'string' && typeof label === 'string') {
          peers.set(id, { id, label, remembered: true, state: 'offline — pair again' });
        }
      }
    } catch (_) { /* Storage may be unavailable. */ }

    function saveDevices() {
      const log = Array.from(peers.values()).filter(p => p.remembered).map(({ id, label }) => ({ id, label }));
      try {
        if (log.length) localStorage.setItem(PEER_LOG_KEY, JSON.stringify(log));
        else localStorage.removeItem(PEER_LOG_KEY);
      } catch (_) { /* Pairing still works in memory. */ }
    }

    function notifyChange() {
      if (typeof onChange === 'function') onChange();
    }

    function setupChannel(peer, dc) {
      peer.dc = dc;
      dc.onopen = () => {
        if (peers.get(peer.id) !== peer) return;
        peer.remembered = true;
        saveDevices();
        peer.state = 'connected';
        notifyChange();
      };
      dc.onclose = () => {
        peer.state = 'closed';
        notifyChange();
      };
      dc.onmessage = (ev) => {
        try {
          if (peers.get(peer.id) !== peer) return;
          const msg = JSON.parse(ev.data);
          if (msg && msg.type === 'report' && msg.report) {
            if (typeof onReport === 'function') onReport(msg.report, peer.id);
          }
        } catch (_) {
          // Ignore malformed messages
        }
      };
    }

    function waitIceComplete(pc) {
      return new Promise((resolve) => {
        if (pc.iceGatheringState === 'complete') {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          pc.removeEventListener('icegatheringstatechange', onState);
          resolve();
        }, 2200);
        function onState() {
          if (pc.iceGatheringState === 'complete') {
            clearTimeout(timer);
            pc.removeEventListener('icegatheringstatechange', onState);
            resolve();
          }
        }
        pc.addEventListener('icegatheringstatechange', onState);
      });
    }

    function makePeer(id, label) {
      if (peers.get(id)?.pc) throw new Error('Already pairing with this device.');
      const pc = new RTCPeerConnection({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
      });
      const peer = { id, label: label || id, pc, dc: null, state: 'pairing' };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected' && peer.dc?.readyState === 'open') peer.state = 'connected';
        else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          peer.state = pc.connectionState;
        }
        notifyChange();
      };
      peers.set(id, peer);
      notifyChange();
      return peer;
    }

    return {
      peers() {
        return Array.from(peers.values()).map((p) => ({
          id: p.id,
          label: p.label,
          state: p.state
        }));
      },
      async offer(label) {
        const id = uid('peer');
        const peer = makePeer(id, label || 'Friend (' + id.slice(-4) + ')');
        const dc = peer.pc.createDataChannel('pua-sync');
        setupChannel(peer, dc);
        const desc = await peer.pc.createOffer();
        await peer.pc.setLocalDescription(desc);
        await waitIceComplete(peer.pc);
        return encodeToken({
          t: 'offer',
          id,
          sdp: peer.pc.localDescription.sdp
        });
      },
      async answer(offerToken, label) {
        const data = decodeToken(offerToken);
        if (data.t !== 'offer' || !data.sdp || !data.id) {
          throw new Error('Expected an Invite (offer) room code.');
        }
        const peer = makePeer(data.id, label || 'Host (' + data.id.slice(-4) + ')');
        peer.pc.ondatachannel = (ev) => setupChannel(peer, ev.channel);
        await peer.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
        const desc = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(desc);
        await waitIceComplete(peer.pc);
        return encodeToken({
          t: 'answer',
          id: data.id,
          sdp: peer.pc.localDescription.sdp
        });
      },
      async finish(answerToken) {
        const data = decodeToken(answerToken);
        if (data.t !== 'answer' || !data.sdp || !data.id) {
          throw new Error('Expected a Response (answer) room code.');
        }
        const peer = peers.get(data.id);
        if (!peer?.pc) {
          throw new Error('No pending invite matches this response code.');
        }
        await peer.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
        notifyChange();
      },
      async send(id, report) {
        const peer = peers.get(id);
        if (!peer || !peer.dc || peer.dc.readyState !== 'open') {
          throw new Error('Peer is not connected yet.');
        }
        // Send report without any raw events
        const cleanReport = Object.assign({}, report);
        delete cleanReport.events;
        peer.dc.send(JSON.stringify({ type: 'report', report: cleanReport }));
      },
      unpair(id) {
        const peer = peers.get(id);
        if (!peer) return;
        try {
          if (peer.dc) peer.dc.close();
          peer.pc?.close();
        } catch (_) {
          // Ignore
        }
        peers.delete(id);
        saveDevices();
        notifyChange();
      },
      close() {
        for (const id of Array.from(peers.keys())) {
          this.unpair(id);
        }
      }
    };
  }

  // =========================================================================
  // 6. Live Capture Controller
  // =========================================================================

  function mountCapture(controlsEl, dialogEl, ctx) {
    let state = 'idle'; // 'idle' | 'recording' | 'paused'
    let currentView = ctx.view || 'overview';
    let sessionEvents = [];
    let activeSlice = null;
    let lastInputAt = 0;
    let lastMoveAt = 0;
    let tickTimer = null;
    let switchesCount = 0;
    let totalKeys = 0;
    let totalMoves = 0;
    let totalClicks = 0;

    function viewToActivity(v) {
      if (v === 'weekly') return 'review';
      if (v === 'privacy') return 'audit';
      if (v === 'share') return 'sharing';
      return 'analysis';
    }

    function viewToLabel(v) {
      if (v === 'weekly') return 'Weekly Trends';
      if (v === 'privacy') return 'Privacy Vault';
      if (v === 'share') return 'Peer Share';
      return 'Report Overview';
    }

    function openSlice(app, activity, at) {
      activeSlice = { app, activity, at, keys: 0, moves: 0, clicks: 0 };
    }

    function closeSlice(endAt) {
      if (!activeSlice) return;
      if (endAt > activeSlice.at) {
        sessionEvents.push({
          app: activeSlice.app,
          activity: activeSlice.activity,
          at: activeSlice.at,
          end: endAt,
          keys: activeSlice.keys,
          moves: activeSlice.moves,
          clicks: activeSlice.clicks
        });
      }
      activeSlice = null;
    }

    function startRecording() {
      const now = Date.now();
      state = 'recording';
      sessionEvents = [];
      switchesCount = 0;
      totalKeys = 0;
      totalMoves = 0;
      totalClicks = 0;
      lastInputAt = now;
      openSlice(viewToLabel(currentView), viewToActivity(currentView), now);
      tickTimer = setInterval(onTick, 1000);
      renderControls();
      ctx.notify('Live capture started. Counts only — no typed text is recorded.');
    }

    function pauseRecording() {
      if (state !== 'recording') return;
      closeSlice(Date.now());
      state = 'paused';
      renderControls();
      ctx.notify('Live capture paused.');
    }

    function resumeRecording() {
      if (state !== 'paused') return;
      const now = Date.now();
      state = 'recording';
      lastInputAt = now;
      openSlice(viewToLabel(currentView), viewToActivity(currentView), now);
      renderControls();
      ctx.notify('Live capture resumed.');
    }

    function stopAndSave() {
      if (state === 'idle') return;
      const now = Date.now();
      if (state === 'recording') closeSlice(now);
      clearInterval(tickTimer);
      tickTimer = null;
      state = 'idle';

      const events = normalizeEvents(sessionEvents);
      if (events.length === 0) {
        renderControls();
        ctx.notify('Recording stopped (too short to save).');
        return;
      }
      const sess = normalizeSession({
        id: uid('live'),
        name: 'Live Session · ' + formatTime(events[0].at),
        source: 'live',
        events,
        applied: []
      });
      ctx.save(sess);
      ctx.go('overview');
      renderControls();
      ctx.notify('Live session saved and analyzed.');
    }

    function onTick() {
      if (state !== 'recording' || !activeSlice) return;
      const now = Date.now();
      if (!document.hidden && activeSlice.activity !== 'idle' && activeSlice.activity !== 'away') {
        if (now - lastInputAt >= IDLE_THRESHOLD_MS) {
          closeSlice(now);
          openSlice(viewToLabel(currentView), 'idle', now);
        }
      }
      updateLiveStatsText();
    }

    function wakeFromIdle(now) {
      if (state !== 'recording') return;
      lastInputAt = now;
      if (activeSlice && (activeSlice.activity === 'idle' || activeSlice.activity === 'away')) {
        closeSlice(now);
        openSlice(viewToLabel(currentView), viewToActivity(currentView), now);
      }
    }

    function onKeyDown() {
      if (state !== 'recording') return;
      // Never read e.key, e.code, or input values — count only!
      const now = Date.now();
      wakeFromIdle(now);
      if (activeSlice) activeSlice.keys += 1;
      totalKeys += 1;
    }

    function onMouseMove() {
      if (state !== 'recording') return;
      const now = Date.now();
      if (now - lastMoveAt < 250) return;
      lastMoveAt = now;
      wakeFromIdle(now);
      if (activeSlice) activeSlice.moves += 1;
      totalMoves += 1;
    }

    function onClick() {
      if (state !== 'recording') return;
      const now = Date.now();
      wakeFromIdle(now);
      if (activeSlice) activeSlice.clicks += 1;
      totalClicks += 1;
    }

    function onVisibilityChange() {
      if (state !== 'recording') return;
      const now = Date.now();
      if (document.hidden) {
        closeSlice(now);
        openSlice(viewToLabel(currentView), 'away', now);
      } else {
        wakeFromIdle(now);
      }
    }

    function askConsentAndStart() {
      if (Store.hasConsent()) {
        startRecording();
        return;
      }
      if (!dialogEl) {
        ctx.notify('Capture consent unavailable.');
        return;
      }
      dialogEl.replaceChildren(
        el('div', { className: 'consent-card consent-box' },
          el('h2', { id: 'consent-title' }, 'Local Capture Consent'),
          el('p', null, 'This web edition records only activity while this app is open:'),
          el('ul', null,
            el('li', null, 'Active view name and timestamps'),
            el('li', null, 'Keystroke, mouse-move, and click counts (never the text you type)'),
            el('li', null, 'Idle gaps (≥30s) and tab-away pauses')
          ),
          el('p', { className: 'muted' }, 'Everything stays in your browser on this device. No cloud, no screenshots, no external OS tracking.'),
          el('div', { className: 'consent-actions' },
            el('button', {
              type: 'button',
              className: 'btn',
              onClick: () => {
                if (typeof dialogEl.close === 'function') dialogEl.close();
                else dialogEl.removeAttribute('open');
                ctx.notify('Capture declined.');
              }
            }, 'Cancel'),
            el('button', {
              type: 'button',
              className: 'btn primary',
              onClick: () => {
                Store.setConsent(true);
                if (typeof dialogEl.close === 'function') dialogEl.close();
                else dialogEl.removeAttribute('open');
                startRecording();
              }
            }, 'Agree & Start')
          )
        )
      );
      if (typeof dialogEl.showModal === 'function') {
        try {
          dialogEl.showModal();
        } catch (_) {
          dialogEl.setAttribute('open', '');
        }
      } else {
        dialogEl.setAttribute('open', '');
      }
    }

    const statsSpan = controlsEl.querySelector('.capture-intro p');
    function updateLiveStatsText() {
      if (!statsSpan) return;
      if (state === 'idle') {
        statsSpan.textContent = 'Only activity inside this app is counted.';
        return;
      }
      const elapsed = sessionEvents.reduce((s, e) => s + (e.end - e.at), 0) +
        (activeSlice ? Date.now() - activeSlice.at : 0);
      statsSpan.textContent = `${state === 'paused' ? 'Paused' : 'Live'} · ${formatDuration(elapsed)} · ${totalKeys} keys · ${totalMoves} moves · ${totalClicks} clicks · ${switchesCount} switches`;
    }

    const start = controlsEl.querySelector('#capture-start');
    const pause = controlsEl.querySelector('#capture-pause');
    const stop = controlsEl.querySelector('#capture-stop');
    start.onclick = askConsentAndStart;
    pause.onclick = () => state === 'paused' ? resumeRecording() : pauseRecording();
    stop.onclick = stopAndSave;

    function renderControls() {
      updateLiveStatsText();
      const idle = state === 'idle';
      start.disabled = !idle;
      pause.disabled = stop.disabled = idle;
      pause.textContent = state === 'paused' ? 'Resume' : 'Pause';
      stop.textContent = idle ? 'Stop' : 'Stop & Save';
      controlsEl.querySelector('.eyebrow').textContent = idle ? 'A SESSION, WHEN YOU’RE READY' : state.toUpperCase();
      const method = state === 'recording' ? 'addEventListener' : 'removeEventListener';
      document[method]('keydown', onKeyDown, true);
      document[method]('mousemove', onMouseMove);
      document[method]('click', onClick, true);
      document[method]('visibilitychange', onVisibilityChange);
    }

    renderControls();

    return {
      setView(v) {
        if (v === currentView) return;
        currentView = v;
        if (state === 'recording') {
          const now = Date.now();
          closeSlice(now);
          switchesCount += 1;
          openSlice(viewToLabel(v), viewToActivity(v), now);
          updateLiveStatsText();
        }
      },
      discard() {
        clearInterval(tickTimer);
        tickTimer = activeSlice = null;
        sessionEvents = [];
        switchesCount = totalKeys = totalMoves = totalClicks = lastInputAt = lastMoveAt = 0;
        state = 'idle';
        renderControls();
      }
    };
  }

  // =========================================================================
  // 7. View Renderers (Overview, Weekly, Privacy, Share)
  // =========================================================================

  function renderOverview(root, ctx) {
    const report = ctx.report;
    if (!report) {
      root.replaceChildren(
        el('section', { className: 'panel report-empty' },
          el('p', { className: 'eyebrow' }, 'No Session Selected'),
          el('h2', null, 'Load sample data, import a log, or start capture'),
          el('p', { className: 'muted' }, 'Everything is analyzed locally in your browser with zero cloud uploads.'),
          el('div', { className: 'row-actions' },
            el('button', { type: 'button', className: 'btn primary', onClick: () => ctx.loadSample() }, 'Load Sample Session')
          )
        )
      );
      return;
    }

    const isEphemeral = ctx.selected === null;
    const appliedSet = new Set(ctx.selected ? ctx.selected.applied : []);
    const longestFocus = report.focus[0];
    const totalSavedMin = Math.round(report.hacks.reduce((s, h) => s + h.savedSec, 0) / 60);

    const headerActions = [
      el('button', {
        type: 'button',
        className: 'btn',
        onClick: () => {
          exportReport(report);
          ctx.notify('Report exported as printable HTML.');
        }
      }, 'Export HTML / PDF')
    ];
    if (ctx.selected) {
      headerActions.push(
        el('button', {
          type: 'button',
          className: 'btn',
          onClick: () => ctx.drop(ctx.selected.id)
        }, 'Delete Session')
      );
    }

    const headerPanel = el('section', { className: 'panel report-head' },
      el('div', null,
        el('p', { className: 'eyebrow' }, isEphemeral ? 'Shared Ephemeral Report' : `${report.name ? ctx.selected.source.toUpperCase() : 'SESSION'} · ${formatDate(report.start)}`),
        el('h2', null, report.name),
        el('p', { className: 'muted' },
          report.start
            ? `${formatTime(report.start)} – ${formatTime(report.end)} · Potential savings: ~${totalSavedMin}m/session`
            : 'No timed events in this session.'
        )
      ),
      el('div', { className: 'row-actions' }, ...headerActions)
    );

    const kpis = el('section', { className: 'kpi-grid' },
      kpiCard('Active Time', formatDuration(report.activeMs), `${report.activities.length} activities`),
      kpiCard('Switch Rate', `${report.perHour}/hr`, `${report.switches} total switches`),
      kpiCard('Longest Focus', longestFocus ? formatDuration(longestFocus.end - longestFocus.start) : '0m', longestFocus ? longestFocus.app : '—'),
      kpiCard('Peak / Frag Hour', `${formatHour(report.peak)} / ${formatHour(report.fragmented)}`, `Idle: ${formatDuration(report.idleMs + report.awayMs)} (${report.idleCount})`)
    );

    // Ranked Hacks
    const hackCards = report.hacks.length
      ? report.hacks.map((h) => {
          const isApplied = appliedSet.has(h.id);
          const cardChildren = [
            el('div', { className: 'hack-top' },
              el('span', { className: 'badge' }, `${h.kind} · ~${Math.max(1, Math.round(h.savedSec / 60))}m saved`),
              ctx.selected ? el('button', {
                type: 'button',
                className: isApplied ? 'btn primary' : 'btn',
                onClick: () => {
                  const nextApplied = new Set(ctx.selected.applied);
                  if (nextApplied.has(h.id)) nextApplied.delete(h.id);
                  else nextApplied.add(h.id);
                  ctx.save(Object.assign({}, ctx.selected, { applied: Array.from(nextApplied) }));
                }
              }, isApplied ? 'Applied ✓' : 'Mark Applied') : null
            ),
            el('h3', null, h.title),
            el('p', null, el('strong', null, 'Observed: '), h.evidence),
            el('p', null, el('strong', null, 'Fix: '), h.fix),
            el('p', { className: 'muted' }, `Basis: ${h.basis}`)
          ];
          return el('article', { className: 'panel hack-card' }, ...cardChildren);
        })
      : [el('p', { className: 'muted' }, 'Record or import more activity to surface specific hacks.')];

    const hacksSection = el('section', { className: 'report-section' },
      el('div', { className: 'section-head' },
        el('h3', null, `Productivity Hacks (${report.hacks.length})`),
        el('span', { className: 'muted' }, 'Ranked by estimated time saved')
      ),
      el('div', { className: 'hacks-grid' }, ...hackCards)
    );

    // Activity & Cadence breakdown
    const maxActMs = report.activities[0] ? report.activities[0].ms : 1;
    const actRows = report.activities.map((a) => {
      const mins = Math.max(0.1, a.ms / 60000);
      const kpm = Math.round(a.keys / mins);
      const cpm = Math.round(a.clicks / mins);
      const pct = Math.round((a.ms / maxActMs) * 100);
      return el('div', { className: 'act-row' },
        el('div', { className: 'act-meta' },
          el('strong', null, `${a.app} · ${a.activity}`),
          el('span', { className: 'tabular' }, `${formatDuration(a.ms)} · ${a.keys} keys (${kpm}/m) · ${a.moves} moves (${Math.round(a.moves / mins)}/m) · ${a.clicks} clicks (${cpm}/m)`)
        ),
        el('div', { className: 'bar-track' },
          el('div', { className: 'bar-fill', style: `width:${pct}%` })
        )
      );
    });

    const actSection = el('section', { className: 'panel report-section' },
      el('h3', null, 'Time & Cadence by Activity'),
      actRows.length ? el('div', { className: 'act-list' }, ...actRows) : el('p', { className: 'muted' }, 'No active intervals.')
    );

    // Hourly Chart
    const hourMax = Math.max(1, ...report.hours.map((h) => h.activeMs + h.idleMs));
    const hourBars = report.hours.map((h) => {
      const actPct = Math.round((h.activeMs / hourMax) * 100);
      const tag = h.at === report.peak ? 'Peak' : h.at === report.fragmented ? 'Frag' : '';
      return el('div', { className: 'hour-col' },
        el('div', { className: 'hour-bar-wrap', title: `${formatHour(h.at)}: ${formatDuration(h.activeMs)} active, ${h.switches} switches` },
          el('div', { className: 'hour-bar', style: `height:${Math.max(4, actPct)}%` })
        ),
        el('div', { className: 'hour-label tabular' }, formatHour(h.at).slice(0, 2)),
        el('div', { className: tag === 'Peak' ? 'hour-sub muted peak' : 'hour-sub muted' }, tag || `${h.switches}sw`)
      );
    });

    const hoursSection = el('section', { className: 'panel report-section' },
      el('h3', null, 'Hourly Active Time & Switches'),
      report.hours.length ? el('div', { className: 'hours-chart' }, ...hourBars) : el('p', { className: 'muted' }, 'No hourly data.')
    );

    root.replaceChildren(
      el('div', { className: 'report' },
        headerPanel,
        kpis,
        hacksSection,
        el('div', { className: 'report-split' }, actSection, hoursSection),
        el('section', { className: 'panel focus-list' },
          el('h3', null, 'Longest uninterrupted focus blocks'),
          ...report.focus.map(f => el('div', { className: 'focus-row' },
            el('strong', null, f.app),
            el('span', null, `${formatTime(f.start)} – ${formatTime(f.end)} · ${formatDuration(f.end - f.start)}`)
          )),
          report.focus.length ? null : el('p', { className: 'muted' }, 'No focus blocks.')
        )
      )
    );
  }

  function kpiCard(label, value, sub) {
    return el('div', { className: 'panel kpi-card' },
      el('span', { className: 'eyebrow' }, label),
      el('div', { className: 'kpi-value tabular' }, value),
      el('span', { className: 'muted' }, sub)
    );
  }

  function renderWeekly(root, ctx) {
    const sessions = ctx.sessions.slice().reverse(); // newest first
    const reports = sessions.map((s) => ({ session: s, report: analyze(s) }));

    // Before / After applied hacks comparison
    const withApplied = reports.filter((r) => r.session.applied.length > 0);
    const withoutApplied = reports.filter((r) => r.session.applied.length === 0);
    const avgRate = (arr) => arr.length
      ? (arr.reduce((s, r) => s + r.report.perHour, 0) / arr.length).toFixed(1)
      : '—';

    // Responsive SVG trend chart (switch rate per hour across sessions)
    const chrono = reports.slice().reverse();
    let chartNode = el('p', { className: 'muted' }, 'Add a session to view your trend.');
    if (chrono.length >= 1) {
      const w = 560;
      const h = 160;
      const pad = 28;
      const maxRate = Math.max(10, ...chrono.map((r) => r.report.perHour));
      const pts = chrono.map((r, i) => {
        // A single saved session is still useful trend data. Center its point
        // instead of dividing by zero or hiding the chart entirely.
        const x = chrono.length === 1
          ? w / 2
          : pad + (i / (chrono.length - 1)) * (w - pad * 2);
        const y = h - pad - (r.report.perHour / maxRate) * (h - pad * 2);
        return { x, y, r };
      });
      const polyPoints = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, width: w, height: h, className: 'trend-svg', style: 'width:min(100%, 560px);height:160px;flex:none', role: 'img', 'aria-label': 'Switch rate trend chart' },
        svgEl('line', { x1: pad, y1: h - pad, x2: w - pad, y2: h - pad, stroke: '#dce4df', 'stroke-width': 1 }),
        svgEl('polyline', { fill: 'none', stroke: '#006958', 'stroke-width': 3, points: polyPoints }),
        ...pts.map((p) => svgEl('circle', { cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: 5, fill: '#f5be59', stroke: '#172e2b', 'stroke-width': 1.5 }))
      );
      chartNode = svg;
    }

    const listRows = reports.map(({ session, report }) =>
      el('div', { className: 'panel session-row' },
        el('div', null,
          el('strong', null, session.name),
          el('p', { className: 'muted tabular' },
            `${session.source} · ${formatDate(report.start)} · ${formatDuration(report.activeMs)} active · ${report.perHour}/hr switches · ${session.applied.length} hacks applied`
          )
        ),
        el('div', { className: 'row-actions' },
          el('button', {
            type: 'button',
            className: ctx.selected && ctx.selected.id === session.id ? 'btn primary' : 'btn',
            onClick: () => ctx.select(session.id)
          }, 'Open'),
          el('button', {
            type: 'button',
            className: 'btn',
            onClick: () => ctx.drop(session.id)
          }, 'Delete')
        )
      )
    );

    root.replaceChildren(
      el('div', { className: 'weekly' },
        el('section', { className: 'panel' },
          el('p', { className: 'eyebrow' }, 'Weekly History & Before/After'),
          el('h2', null, 'Session Trends'),
          el('div', { className: 'kpi-grid' },
            kpiCard('Saved Sessions', String(sessions.length), 'Stored locally'),
            kpiCard('Before Hacks', `${avgRate(withoutApplied)}/hr`, `${withoutApplied.length} sessions`),
            kpiCard('With Hacks Applied', `${avgRate(withApplied)}/hr`, `${withApplied.length} sessions`)
          ),
          el('div', { className: 'trend-wrap' }, chartNode)
        ),
        el('section', { className: 'weekly-list' }, ...listRows)
      )
    );
  }

  function renderPrivacy(root, ctx) {
    const totalEvents = ctx.sessions.reduce((s, sess) => s + sess.events.length, 0);
    let rawBytes = 0;
    try {
      rawBytes = (localStorage.getItem(STORAGE_KEY) || '').length;
    } catch (_) {
      rawBytes = 0;
    }

    const sessionItems = ctx.sessions.map((s) =>
      el('div', { className: 'privacy-sess-row' },
        el('span', null, `${s.name} (${s.events.length} events)`),
        el('button', {
          type: 'button',
          className: 'btn',
          onClick: () => ctx.drop(s.id)
        }, 'Delete')
      )
    );

    root.replaceChildren(
      el('div', { className: 'privacy' },
        el('section', { className: 'panel' },
          el('p', { className: 'eyebrow' }, 'Privacy by Design'),
          el('h2', null, 'What is recorded — and what never is'),
          el('div', { className: 'privacy-grid' },
            el('div', null,
              el('h3', null, 'Recorded Locally'),
              el('ul', null,
                el('li', null, 'Active page/view label inside this app'),
                el('li', null, 'Start/end timestamps and idle gaps (≥30s)'),
                el('li', null, 'Integer counts of keystrokes, mouse moves, and clicks')
              )
            ),
            el('div', null,
              el('h3', null, 'Never Recorded'),
              el('ul', null,
                el('li', null, 'Typed characters, words, passwords, or clipboard'),
                el('li', null, 'Screenshots, audio, or background OS windows'),
                el('li', null, 'No cloud account, no analytics, no external APIs')
              )
            )
          ),
          el('p', { className: 'muted' }, 'Honest limit: because browsers sandbox web apps, live capture only sees activity while this app is open. Import a CSV/JSON log to analyze external computer activity.')
        ),
        el('section', { className: 'panel' },
          el('h3', null, 'Local Storage Inspector'),
          el('p', { className: 'tabular' },
            `${ctx.sessions.length} sessions · ${totalEvents} intervals · ~${(rawBytes / 1024).toFixed(1)} KB on device · 0 text strings stored`
          ),
          el('div', { className: 'privacy-list' }, ...sessionItems),
          el('div', { className: 'row-actions' },
            el('button', {
              type: 'button',
              className: 'btn',
              onClick: () => {
                ctx.resetControllers();
                Store.clearAll();
                ctx.sessions.length = 0;
                ctx.selected = null;
                ctx.report = null;
                ctx.go('overview');
                ctx.notify('All local sessions and consent deleted.');
              }
            }, 'Clear All Local Data')
          )
        )
      )
    );
  }

  function mountShare(ctx, hub) {
    let inviteToken = '';
    let answerToken = '';
    let statusMsg = '';
    let scanStop = null;
    let scanGeneration = 0;
    let resetGeneration = 0;

    async function copyCode(token, label) {
      try {
        await navigator.clipboard.writeText(token);
        ctx.notify(label + ' copied.');
      } catch (_) {
        ctx.notify('Clipboard unavailable. Select and copy the code manually.');
      }
    }

    function stopScan() {
      scanGeneration++;
      if (scanStop) {
        scanStop();
        scanStop = null;
      }
    }

    function refreshPeers(root) {
      const peers = hub.peers();
      const peerRows = peers.length
        ? peers.map((p) =>
            el('div', { className: 'panel peer-row' },
              el('div', null,
                el('strong', null, p.label),
                el('p', { className: 'muted' }, `State: ${p.state}`)
              ),
              el('div', { className: 'row-actions' },
                el('button', {
                  type: 'button',
                  className: 'btn primary',
                  disabled: p.state !== 'connected' || !ctx.report,
                  onClick: async () => {
                    try {
                      await hub.send(p.id, ctx.report);
                      ctx.notify(`Sent "${ctx.report.name}" to ${p.label}.`);
                    } catch (err) {
                      ctx.notify(err.message);
                    }
                  }
                }, 'Send Report'),
                el('button', {
                  type: 'button',
                  className: 'btn',
                  onClick: () => hub.unpair(p.id)
                }, 'Unpair')
              )
            )
          )
        : [el('p', { className: 'muted' }, 'No paired devices yet.')];

      root.querySelector('.peers-title').textContent = `Paired Devices (${peers.length})`;
      root.querySelector('.peers-list').replaceChildren(...peerRows);
    }

    function render(root) {
      if (ctx.view !== 'share') return;
      stopScan();
      const generation = resetGeneration;
      const previous = root.querySelector('.share-input')?.value || '';
      const offerCanvas = el('canvas', { className: 'qr-canvas' });
      const answerCanvas = el('canvas', { className: 'qr-canvas' });
      const pasteInput = el('textarea', {
        className: 'share-input',
        rows: 3,
        placeholder: 'Paste a PUA1:... room code from your friend here'
      });
      const videoEl = el('video', { className: 'qr-video', playsinline: '', muted: '' });
      videoEl.style.display = 'none';
      pasteInput.value = previous;

      if (inviteToken) QR.draw(offerCanvas, inviteToken);
      if (answerToken) QR.draw(answerCanvas, answerToken);

      root.replaceChildren(
        el('div', { className: 'share' },
          el('section', { className: 'panel' },
            el('p', { className: 'eyebrow' }, 'Serverless Peer-to-Peer Sync'),
            el('h2', null, 'Share Session Report via QR or Room Code'),
            el('p', { className: 'muted' }, 'Direct WebRTC connection between two browsers. No server, no account.'),
            statusMsg ? el('p', { className: 'share-status' }, statusMsg) : null,
            el('div', { className: 'share-steps' },
              el('div', { className: 'panel' },
                el('h3', null, '1. Host: Create Invite'),
                el('button', {
                  type: 'button',
                  className: 'btn primary',
                  onClick: async () => {
                    try {
                      statusMsg = 'Creating invite code...';
                      render(root);
                      const token = await hub.offer();
                      if (generation !== resetGeneration) return;
                      inviteToken = token;
                      statusMsg = 'Invite ready — share QR or code with friend.';
                      render(root);
                    } catch (err) {
                      if (generation !== resetGeneration) return;
                      statusMsg = 'Error: ' + err.message;
                      render(root);
                    }
                  }
                }, 'Generate Invite Code'),
                inviteToken ? el('div', { className: 'qr-box' },
                  offerCanvas,
                  el('textarea', { className: 'share-code', readonly: '', rows: 2 }, inviteToken),
                  el('button', {
                    type: 'button',
                    className: 'btn',
                    onClick: () => copyCode(inviteToken, 'Invite code')
                  }, 'Copy Invite')
                ) : null
              ),
              el('div', { className: 'panel' },
                el('h3', null, '2. Join or Complete Pairing'),
                pasteInput,
                el('div', { className: 'row-actions' },
                  el('button', {
                    type: 'button',
                    className: 'btn primary',
                    onClick: async () => {
                      try {
                        const tok = pasteInput.value.trim();
                        if (!tok) return ctx.notify('Paste or scan a room code first.');
                        const parsed = decodeToken(tok);
                        if (parsed.t === 'offer') {
                          const token = await hub.answer(tok);
                          if (generation !== resetGeneration) return;
                          answerToken = token;
                          statusMsg = 'Response code created — send it back to Host.';
                        } else if (parsed.t === 'answer') {
                          await hub.finish(tok);
                          if (generation !== resetGeneration) return;
                          statusMsg = 'Pairing completed! You can now send reports.';
                        } else throw new Error('Unknown room code type.');
                        render(root);
                      } catch (err) {
                        if (generation !== resetGeneration) return;
                        statusMsg = 'Error: ' + err.message;
                        render(root);
                      }
                    }
                  }, 'Accept Code'),
                  el('button', {
                    type: 'button',
                    className: 'btn',
                    onClick: async () => {
                      if (scanStop) {
                        stopScan();
                        videoEl.style.display = 'none';
                        return;
                      }
                      if (!navigator.mediaDevices?.getUserMedia || typeof window.BarcodeDetector !== 'function') {
                        statusMsg = 'Camera QR scan unavailable in this browser — paste the PUA1: room code instead.';
                        render(root);
                        return;
                      }
                      const scan = ++scanGeneration;
                      try {
                        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
                        const release = () => stream.getTracks().forEach(t => t.stop());
                        if (scan !== scanGeneration) return release();
                        scanStop = () => {
                          release();
                          videoEl.srcObject = null;
                          videoEl.style.display = 'none';
                        };
                        videoEl.srcObject = stream;
                        videoEl.style.display = 'block';
                        await videoEl.play();
                        if (scan !== scanGeneration) return;
                        const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
                        const loop = async () => {
                          if (scan !== scanGeneration) return;
                          try {
                            const codes = await detector.detect(videoEl);
                            if (scan !== scanGeneration) return;
                            if (codes.length > 0 && codes[0].rawValue) {
                              pasteInput.value = codes[0].rawValue;
                              stopScan();
                              videoEl.style.display = 'none';
                              ctx.notify('QR code scanned!');
                              return;
                            }
                          } catch (_) {
                            // Continue scanning
                          }
                          requestAnimationFrame(loop);
                        };
                        requestAnimationFrame(loop);
                      } catch (err) {
                        if (scan !== scanGeneration) return;
                        statusMsg = 'Camera access denied — paste the room code instead.';
                        render(root);
                      }
                    }
                  }, 'Scan QR')
                ),
                videoEl,
                answerToken ? el('div', { className: 'qr-box' },
                  answerCanvas,
                  el('textarea', { className: 'share-code', readonly: '', rows: 2 }, answerToken),
                  el('button', {
                    type: 'button',
                    className: 'btn',
                    onClick: () => copyCode(answerToken, 'Response code')
                  }, 'Copy Response')
                ) : null
              )
            )
          ),
          el('section', { className: 'panel' },
            el('h3', { className: 'peers-title' }),
            el('div', { className: 'peers-list' })
          )
        )
      );
      refreshPeers(root);
    }

    return {
      render,
      refreshPeers,
      stopScan,
      destroy() {
        resetGeneration++;
        inviteToken = answerToken = statusMsg = '';
        stopScan();
        hub.close();
      }
    };
  }

  // =========================================================================
  // 8. App Bootstrap & State Context
  // =========================================================================

  function resolveControl(id, innerTag) {
    const node = document.getElementById(id);
    if (!node) return null;
    if (node.tagName === innerTag.toUpperCase()) return node;
    return node.querySelector(innerTag) || node;
  }

  function init() {
    const navEl = document.getElementById('nav');
    const sessionSelect = resolveControl('session', 'select');
    const importBtn = resolveControl('import', 'button');
    const fileInput = resolveControl('file', 'input');
    const sampleBtn = resolveControl('sample', 'button');
    const captureEl = document.getElementById('capture');
    const consentDialog = document.getElementById('consent');
    const viewRoot = document.getElementById('view');
    const statusEl = document.getElementById('status');

    let initialSessions = Store.list();
    if (initialSessions.length === 0) {
      initialSessions = samples(Date.now());
      Store.saveAll(initialSessions);
    }

    let statusTimer;
    let captureCtrl = null;
    let shareCtrl = null;

    const ctx = {
      sessions: initialSessions,
      selected: initialSessions[initialSessions.length - 1] || null,
      report: null,
      view: 'overview',
      resetControllers() {
        captureCtrl.discard();
        shareCtrl.destroy();
      },
      go(view) {
        const valid = ['overview', 'weekly', 'privacy', 'share'];
        ctx.view = valid.includes(view) ? view : 'overview';
        redraw();
      },
      select(id) {
        const found = ctx.sessions.find((s) => s.id === id) || null;
        ctx.selected = found;
        ctx.report = found ? analyze(found) : null;
        ctx.view = 'overview';
        redraw();
      },
      save(session) {
        const norm = normalizeSession(session);
        ctx.sessions = Store.put(norm);
        ctx.selected = ctx.sessions.find((s) => s.id === norm.id) || norm;
        ctx.report = analyze(ctx.selected);
        redraw();
      },
      drop(id) {
        ctx.sessions = Store.remove(id);
        if (ctx.selected && ctx.selected.id === id) {
          ctx.selected = ctx.sessions[ctx.sessions.length - 1] || null;
          ctx.report = ctx.selected ? analyze(ctx.selected) : null;
        }
        redraw();
        ctx.notify('Session deleted.');
      },
      loadSample() {
        const builtIn = samples(Date.now());
        for (const s of builtIn) {
          ctx.sessions = Store.put(s);
        }
        const newest = builtIn[builtIn.length - 1];
        ctx.selected = ctx.sessions.find((s) => s.id === newest.id) || newest;
        ctx.report = analyze(ctx.selected);
        ctx.view = 'overview';
        redraw();
        ctx.notify('Loaded built-in sample sessions.');
      },
      receive(report) {
        if (!validReport(report)) {
          ctx.notify('Invalid shared report. The current session was kept.');
          return;
        }
        ctx.selected = null;
        ctx.report = report;
        ctx.view = 'overview';
        redraw();
        ctx.notify(`Received shared report: ${report.name || 'Peer Report'}`);
      },
      notify(message) {
        clearTimeout(statusTimer);
        statusEl.textContent = String(message || '');
        statusTimer = setTimeout(() => { statusEl.textContent = ''; }, 6000);
      }
    };

    ctx.report = ctx.selected ? analyze(ctx.selected) : null;

    const hub = createShareHub(
      () => {
        if (ctx.view === 'share') shareCtrl.refreshPeers(viewRoot);
      },
      (report) => ctx.receive(report)
    );
    shareCtrl = mountShare(ctx, hub);
    window.addEventListener('pagehide', shareCtrl.stopScan);

    function syncChrome() {
      if (navEl) {
        const items = navEl.querySelectorAll('[data-view]');
        for (const item of items) {
          const active = item.dataset.view === ctx.view;
          item.setAttribute('aria-current', active ? 'page' : 'false');
          item.classList.toggle('is-active', active);
        }
      }
      if (sessionSelect) {
        const opts = ctx.sessions.slice().reverse().map((s) => {
          const o = document.createElement('option');
          o.value = s.id;
          o.textContent = s.name;
          if (ctx.selected && ctx.selected.id === s.id) o.selected = true;
          return o;
        });
        if (!ctx.selected) {
          const o = document.createElement('option');
          o.value = '';
          o.textContent = ctx.report ? `Shared: ${ctx.report.name}` : 'No session selected';
          o.selected = true;
          opts.unshift(o);
        }
        sessionSelect.replaceChildren(...opts);
      }
    }

    function redraw() {
      syncChrome();
      if (!viewRoot) return;
      document.querySelector('.welcome-row').hidden = ctx.view !== 'overview';
      if (ctx.view !== 'share') shareCtrl.stopScan();
      captureCtrl?.setView(ctx.view);
      if (ctx.view === 'weekly') renderWeekly(viewRoot, ctx);
      else if (ctx.view === 'privacy') renderPrivacy(viewRoot, ctx);
      else if (ctx.view === 'share') shareCtrl.render(viewRoot);
      else renderOverview(viewRoot, ctx);
    }

    if (navEl) {
      document.addEventListener('click', (e) => {
        const target = e.target.closest('[data-view]');
        if (!target) return;
        e.preventDefault();
        ctx.go(target.dataset.view);
      });
    }

    if (sessionSelect) {
      sessionSelect.addEventListener('change', () => {
        if (sessionSelect.value) ctx.select(sessionSelect.value);
      });
    }

    if (importBtn && fileInput) {
      importBtn.addEventListener('click', () => fileInput.click());
    }

    if (fileInput) {
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        try {
          const text = await file.text();
          const fmt = /\.json$/i.test(file.name) ? 'json' : /\.csv$/i.test(file.name) ? 'csv' : undefined;
          const session = parseLog(text, fmt, file.name);
          ctx.save(session);
          ctx.go('overview');
          ctx.notify(`Imported "${session.name}" (${session.events.length} intervals).`);
        } catch (err) {
          ctx.notify('Import failed: ' + err.message);
        } finally {
          fileInput.value = '';
        }
      });
    }

    if (sampleBtn) {
      sampleBtn.addEventListener('click', () => ctx.loadSample());
    }

    captureCtrl = mountCapture(captureEl, consentDialog, ctx);
    redraw();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

import { useState, useEffect, useRef } from 'react';
import { signOut, signInWithPopup } from 'firebase/auth';
import { collection, query, where, getDocs, doc, getDoc, setDoc } from 'firebase/firestore';
import { track } from '@vercel/analytics';
import { auth, db, provider } from '../firebase';
import { POOLS, SESSION_TYPES } from '../data/pools';
import MyPools from './MyPools';
import SettingsTab from './SettingsTab';

const FULL_DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

function dateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function getDateLabel(offset) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  const dateStr = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  if (offset === 0) return `Today, ${dateStr}`;
  if (offset === 1) return `Tomorrow, ${dateStr}`;
  return `${FULL_DAYS[d.getDay()]}, ${dateStr}`;
}

function formatTimeRange(start, end) {
  const startPeriod = start.match(/(AM|PM)/i)?.[1]?.toUpperCase();
  const endPeriod = end.match(/(AM|PM)/i)?.[1]?.toUpperCase();
  if (startPeriod && startPeriod === endPeriod) {
    return `${start.replace(/\s*(AM|PM)/i, '')}–${end}`;
  }
  return `${start}–${end}`;
}

function timeToMinutes(t) {
  const m = t.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return 0;
  let h = parseInt(m[1]), min = parseInt(m[2]);
  const ampm = m[3].toUpperCase();
  if (ampm === 'PM' && h !== 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;
  return h * 60 + min;
}

function groupByTime(sessions) {
  const map = {};
  sessions.forEach(s => {
    const key = s.start;
    if (!map[key]) map[key] = [];
    map[key].push(s);
  });
  return Object.entries(map).sort(([a], [b]) => timeToMinutes(a) - timeToMinutes(b));
}

function getPoolName(poolId) {
  return POOLS.find(p => p.id === poolId)?.name || poolId;
}

function formatDateStr(ds) {
  const [, m, d] = ds.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

function formatDateLong(isoDate) {
  if (!isoDate) return '';
  const [y, m, d] = isoDate.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

function daysAgoText(isoDate) {
  if (!isoDate) return '';
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const rain = new Date(isoDate + 'T12:00:00');
  const days = Math.round((today - rain) / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return '1 day ago';
  return `${days} days ago`;
}

const TOOLTIP_TEXT = {
  lap: 'Designated lane swimming. Lanes may be shared with other swimmers.',
  family: 'Open recreational swimming for all ages. Pool is not divided into lanes.',
  community: 'Open recreational swimming, typically shared with lessons or other programs.',
  rec: 'Open recreational swimming for all ages.',
  tot: 'Shallow-water session designed for young children and parents.',
  open: 'General recreational swimming open to the public.',
  masters: 'Coached swim program for adult competitive swimmers. Masters shares pool space during lap hours, which may mean fewer available lanes.',
  'open-water': 'Open water swimming in the SF Bay. Swimmable when tide is at least 3.5 feet. No lifeguard on duty.',
};

export default function Schedule({ user }) {
  const [activeTab, setActiveTab] = useState('schedule');
  const [mode, setMode] = useState('lap');
  const [dayOffset, setDayOffset] = useState(0);
  const [tooltip, setTooltip] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [closureNotices, setClosureNotices] = useState({});
  const [poolMeta, setPoolMeta] = useState({});
  const [gmailMeta, setGmailMeta] = useState(null);
  const [undoToast, setUndoToast] = useState(null);
  const [rainAdvisory, setRainAdvisory] = useState(null);
  const [rainSheetOpen, setRainSheetOpen] = useState(false);
  const undoTimerRef = useRef(null);
  const PREFS_EMPTY = { lap_favorites: [], family_favorites: [], lap_hidden: [], family_hidden: [] };

  function loadLocalPrefs() {
    try {
      const raw = localStorage.getItem('pool_preferences');
      if (!raw) return PREFS_EMPTY;
      const p = JSON.parse(raw);
      return {
        lap_favorites: p.lap_favorites || [],
        family_favorites: p.family_favorites || [],
        lap_hidden: p.lap_hidden || [],
        family_hidden: p.family_hidden || [],
      };
    } catch { return PREFS_EMPTY; }
  }

  function saveLocalPrefs(prefs) {
    try { localStorage.setItem('pool_preferences', JSON.stringify(prefs)); } catch {}
  }

  const [preferences, setPreferences] = useState(() => loadLocalPrefs());
  const dateInputRef = useRef(null);
  const prevUserRef = useRef(undefined);

  useEffect(() => {
    async function fetchSchedule() {
      setLoading(true);
      const d = new Date();
      d.setDate(d.getDate() + dayOffset);
      const ds = dateStr(d);

      setFetchError(false);
      try {
        const q = query(collection(db, 'schedules'), where('date', '==', ds));
        const snap = await getDocs(q);
        const allSessions = [];
        let latestUpdate = null;
        const notices = {};

        snap.forEach(doc => {
          const data = doc.data();
          if (data.sessions) {
            data.sessions.forEach(s => {
              allSessions.push({ ...s, poolId: data.poolId });
            });
          }
          if (data.closureNotice) {
            notices[data.poolId] = data.closureNotice;
          }
          if (data.lastUpdated && (!latestUpdate || data.lastUpdated > latestUpdate)) {
            latestUpdate = data.lastUpdated;
          }
        });

        // Deduplicate in case the stored data has overlapping sessions
        const seen = new Set();
        const deduped = allSessions.filter(s => {
          const key = `${s.poolId}|${s.start}|${s.end}|${s.type}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });

        setSessions(deduped);
        setLastUpdated(latestUpdate);
        setClosureNotices(notices);
      } catch (err) {
        console.error('Failed to fetch schedule:', err);
        setFetchError(true);
      }
      setLoading(false);
    }
    fetchSchedule();
  }, [dayOffset, retryKey]);

  useEffect(() => {
    async function fetchPoolMeta() {
      try {
        const snap = await getDocs(collection(db, 'pool_meta'));
        const meta = {};
        snap.forEach(d => { meta[d.id] = d.data(); });
        setPoolMeta(meta);
      } catch (err) {
        console.error('Failed to fetch pool meta:', err);
      }
    }
    fetchPoolMeta();
  }, []);

  useEffect(() => {
    async function fetchGmailMeta() {
      try {
        const snap = await getDoc(doc(db, 'scraper_meta', 'gmail'));
        if (snap.exists()) setGmailMeta(snap.data());
      } catch {}
    }
    fetchGmailMeta();
  }, []);

  useEffect(() => {
    async function fetchRainAdvisory() {
      try {
        const snap = await getDoc(doc(db, 'rain_advisory', 'berkeley-marina'));
        console.log('[rain] doc exists:', snap.exists(), snap.data());
        if (snap.exists()) setRainAdvisory(snap.data());
      } catch (err) {
        console.error('[rain] fetch error:', err);
      }
    }
    fetchRainAdvisory();
  }, []);

  useEffect(() => {
    if (prevUserRef.current === null && user) {
      track('sign_in_completed');
    }
    prevUserRef.current = user ?? null;
  }, [user]);

  useEffect(() => {
    if (!loading && !fetchError && sessions.length === 0) {
      track('empty_state_shown', { day_offset: dayOffset, mode });
    }
  }, [loading, fetchError]);

  useEffect(() => {
    if (!user) return; // signed out: keep whatever is in localStorage (already loaded as initial state)
    async function loadPrefs() {
      const snap = await getDoc(doc(db, 'user_preferences', user.uid));
      if (snap.exists()) {
        const data = snap.data();
        const prefs = {
          lap_favorites: data.lap_favorites || [],
          family_favorites: data.family_favorites || [],
          lap_hidden: data.lap_hidden || [],
          family_hidden: data.family_hidden || [],
        };
        setPreferences(prefs);
        saveLocalPrefs(prefs);
      }
    }
    loadPrefs();
  }, [user]);

  async function toggleHidden(poolId, hiddenMode) {
    const key = `${hiddenMode}_hidden`;
    const isCurrentlyHidden = preferences[key].includes(poolId);
    track('pool_visibility_toggled', { pool: poolId, mode: hiddenMode, action: isCurrentlyHidden ? 'show' : 'hide' });
    const updated = isCurrentlyHidden
      ? preferences[key].filter(id => id !== poolId)
      : [...preferences[key], poolId];
    const newPrefs = { ...preferences, [key]: updated };
    setPreferences(newPrefs);
    saveLocalPrefs(newPrefs);
    if (user) {
      await setDoc(doc(db, 'user_preferences', user.uid), { [key]: updated }, { merge: true });
    }
    if (!isCurrentlyHidden) {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      setUndoToast({ poolId, mode: hiddenMode });
      undoTimerRef.current = setTimeout(() => setUndoToast(null), 5000);
    } else if (undoToast?.poolId === poolId) {
      clearTimeout(undoTimerRef.current);
      setUndoToast(null);
    }
  }

  function undoHide() {
    if (!undoToast) return;
    clearTimeout(undoTimerRef.current);
    const { poolId, mode: hiddenMode } = undoToast;
    track('undo_hide_used', { pool: poolId, mode: hiddenMode });
    setUndoToast(null);
    toggleHidden(poolId, hiddenMode);
  }

  async function toggleFavorite(poolId, favMode) {
    const key = `${favMode}_favorites`;
    const isCurrentlyFavorited = preferences[key].includes(poolId);
    track('favorite_toggled', { pool: poolId, mode: favMode, action: isCurrentlyFavorited ? 'remove' : 'add' });
    const updated = isCurrentlyFavorited
      ? preferences[key].filter(id => id !== poolId)
      : [...preferences[key], poolId];
    const newPrefs = { ...preferences, [key]: updated };
    setPreferences(newPrefs);
    saveLocalPrefs(newPrefs);
    if (user) {
      await setDoc(doc(db, 'user_preferences', user.uid), { [key]: updated }, { merge: true });
    }
  }

  const currentFavorites = mode === 'lap' ? preferences.lap_favorites : preferences.family_favorites;
  const favSet = new Set(currentFavorites);

  const hiddenSet = new Set(mode === 'lap' ? preferences.lap_hidden : preferences.family_hidden);

  const viewDateStr = (() => { const d = new Date(); d.setDate(d.getDate() + dayOffset); return dateStr(d); })();
  const todayDateStr = dateStr(new Date());
  const nowMs = Date.now();

  // Compute advisory level for the viewed date, not today.
  // The scraper stores lastRainDate + severity; we derive the tier here.
  const rainLevel = (() => {
    if (!rainAdvisory?.lastRainDate) return 'none';
    const rainDate = new Date(rainAdvisory.lastRainDate + 'T12:00:00');
    const viewDate = new Date(viewDateStr + 'T12:00:00');
    const daysAfter = Math.round((viewDate - rainDate) / 86400000);
    if (rainAdvisory.severity === 'heavy') {
      if (daysAfter >= 1 && daysAfter <= 3) return 'closed';
      if (daysAfter >= 4 && daysAfter <= 5) return 'caution';
    } else if (rainAdvisory.severity === 'light') {
      if (daysAfter >= 1 && daysAfter <= 2) return 'caution';
    }
    return 'none';
  })();

  // Raw per-pool health warnings. Gap warning requires scheduledThrough < today
  // so weekly-schedule pools (e.g. Albany) don't falsely warn about future dates
  // before the next PDF has been published.
  const rawHealthWarnings = Object.entries(poolMeta).flatMap(([poolId, meta]) => {
    const pool = POOLS.find(p => p.id === poolId);
    if (!pool?.swimTypes?.includes(mode)) return [];
    if (hiddenSet.has(poolId)) return [];

    if (meta.scheduledThrough && meta.scheduledThrough < viewDateStr && meta.scheduledThrough < todayDateStr) {
      return [{ poolId, type: 'gap', message: `No schedule available past ${formatDateStr(meta.scheduledThrough)}` }];
    }
    if (meta.lastRun) {
      const hoursAgo = (nowMs - new Date(meta.lastRun).getTime()) / 3600000;
      if (hoursAgo > 30) {
        const daysAgo = Math.floor(hoursAgo / 24);
        return [{ poolId, type: 'stale', message: `Schedule may be outdated — last updated ${daysAgo} day${daysAgo !== 1 ? 's' : ''} ago` }];
      }
    }
    if (meta.scheduleWarning) {
      return [{ poolId, type: 'unverified', message: meta.scheduleWarning }];
    }
    return [];
  });

  // Group warnings with identical (type, message) so pools like Albany's indoor+outdoor
  // appear as one entry. When pool names share a common venue prefix (before "·"),
  // display them as "{Venue} pools" instead of listing each individually.
  const healthWarnings = (() => {
    const seen = new Map();
    const ordered = [];
    for (const w of rawHealthWarnings) {
      const key = `${w.type}|${w.message}`;
      if (seen.has(key)) {
        seen.get(key).poolIds.push(w.poolId);
      } else {
        const entry = { ...w, poolIds: [w.poolId] };
        seen.set(key, entry);
        ordered.push(entry);
      }
    }
    return ordered;
  })();

  function getWarningGroupName(poolIds) {
    if (poolIds.length === 1) return getPoolName(poolIds[0]);
    const prefixes = poolIds.map(id => getPoolName(id).split('·')[0].trim());
    if (prefixes.every(p => p === prefixes[0])) return `${prefixes[0]} pools`;
    const names = poolIds.map(getPoolName);
    if (names.length === 2) return `${names[0]} & ${names[1]}`;
    return `${names.slice(0, -1).join(', ')} & ${names.at(-1)}`;
  }

  const gmailWarning = (() => {
    if (!gmailMeta) return null;
    if (!gmailMeta.success) return 'Closure notice emails may be missing — the email scraper encountered an error.';
    const ageH = (Date.now() - new Date(gmailMeta.lastRun).getTime()) / 3600000;
    if (ageH > 48) {
      const daysAgo = Math.floor(ageH / 24);
      return `Closure notice emails may be delayed — last checked ${daysAgo} day${daysAgo !== 1 ? 's' : ''} ago.`;
    }
    return null;
  })();

  // Build a masters lookup for adding notes to overlapping lap sessions
  const mastersByPool = {};
  sessions.filter(s => s.type === 'masters').forEach(s => {
    if (!mastersByPool[s.poolId]) mastersByPool[s.poolId] = [];
    mastersByPool[s.poolId].push(s);
  });
  function hasOverlappingMasters(s) {
    return (mastersByPool[s.poolId] || []).some(m => {
      const lapStart = timeToMinutes(s.start), lapEnd = timeToMinutes(s.end);
      const mStart = timeToMinutes(m.start), mEnd = timeToMinutes(m.end);
      return lapStart < mEnd && mStart < lapEnd;
    });
  }

  const filtered = sessions.filter(s =>
    !hiddenSet.has(s.poolId) &&
    !(rainLevel === 'closed' && s.poolId === 'berkeley-marina') &&
    (mode === 'lap'
      ? s.type === 'lap' || s.type === 'open-water'
      : ['family','rec','community','tot','open'].includes(s.type))
  );
  const sorted = [...filtered].sort((a, b) => {
    const aFav = favSet.has(a.poolId) ? 0 : 1;
    const bFav = favSet.has(b.poolId) ? 0 : 1;
    if (aFav !== bFav) return aFav - bFav;
    return getPoolName(a.poolId).localeCompare(getPoolName(b.poolId));
  });
  const grouped = groupByTime(sorted);

  const hasHiddenSessionsForMode = sessions.some(s => {
    if (!hiddenSet.has(s.poolId)) return false;
    return mode === 'lap'
      ? s.type === 'lap' || s.type === 'open-water'
      : ['family', 'rec', 'community', 'tot', 'open'].includes(s.type);
  });

  // Pools that exist for this mode but have no sessions and no closure notice today
  const activePools = new Set([
    ...sessions.filter(s => mode === 'lap'
      ? (s.type === 'lap' || s.type === 'open-water')
      : ['family','rec','community','tot','open'].includes(s.type)
    ).map(s => s.poolId),
    ...Object.keys(closureNotices),
  ]);
  const inactivePools = POOLS.filter(p =>
    p.swimTypes?.includes(mode) &&
    !activePools.has(p.id) &&
    !hiddenSet.has(p.id)
  );

  const freshnessText = lastUpdated
    ? `Updated ${new Date(lastUpdated).toLocaleDateString('en-US', {month:'short', day:'numeric'})} · ${new Date(lastUpdated).toLocaleTimeString('en-US', {hour:'numeric', minute:'2-digit'})}`
    : null;

  const TAB_TITLES = { schedule: 'PoolFinder', 'my-pools': 'My Pools', settings: 'Settings' };

  return (
    <div className="screen">
      {/* Header */}
      <div className="header">
        <div className="app-title-wrap">
          <img src="/apple-touch-icon.png" className="app-header-icon" alt="" />
          <h1 className="app-title">{TAB_TITLES[activeTab]}</h1>
          {activeTab === 'schedule' && !loading && freshnessText && (
            <span className="app-title-freshness">{freshnessText}</span>
          )}
        </div>
        {activeTab !== 'settings' && (
          user ? (
            <button className="avatar-btn" onClick={() => signOut(auth)} title="Sign out">
              {user.photoURL
                ? <img src={user.photoURL} alt="avatar" className="avatar" />
                : <div className="avatar-placeholder">{user.displayName?.[0]}</div>
              }
            </button>
          ) : (
            <button className="sign-in-btn" onClick={() => { track('sign_in_started'); signInWithPopup(auth, provider); }}>
              Sign in
            </button>
          )
        )}
      </div>

      {/* Schedule tab content */}
      {activeTab === 'schedule' && (
        <>
          {/* Mode toggle */}
          <div className="mode-toggle-wrap">
            <div className="mode-toggle">
              <button className={`mode-btn ${mode==='lap'?'active':''}`} onClick={() => { setMode('lap'); track('mode_toggled', { mode: 'lap' }); }}>Lap</button>
              <button className={`mode-btn ${mode==='family'?'active':''}`} onClick={() => { setMode('family'); track('mode_toggled', { mode: 'family' }); }}>Family</button>
            </div>
          </div>

          {/* Closure / modification notices — grouped by normalized message so multiple
              pools with the same closure (e.g. "Closed" on a holiday) collapse into one banner */}
          {!loading && (() => {
            const modeNotices = Object.entries(closureNotices).filter(([poolId]) => {
              const pool = POOLS.find(p => p.id === poolId);
              return pool?.swimTypes?.includes(mode);
            });
            if (modeNotices.length === 0) return null;

            // Strip "— see [url] for details" so website-scraped closures group together
            const normalize = n => n.replace(/\s*[—–-]\s*see\s+\S+\s+for details\.?\s*$/i, '').trim();

            const groupMap = {};
            for (const [poolId, notice] of modeNotices) {
              const key = normalize(notice);
              if (!groupMap[key]) groupMap[key] = { label: key, entries: [] };
              groupMap[key].entries.push(poolId);
            }
            const groups = Object.values(groupMap);

            const joinNames = ids => {
              const names = ids.map(getPoolName);
              if (names.length === 1) return names[0];
              if (names.length === 2) return `${names[0]} & ${names[1]}`;
              return `${names.slice(0, -1).join(', ')} & ${names.at(-1)}`;
            };

            return (
              <div className="closure-notices">
                {groups.map((group, i) => {
                  const links = group.entries
                    .map(poolId => ({ poolId, pool: POOLS.find(p => p.id === poolId) }))
                    .filter(({ pool }) => pool?.websiteUrl);
                  return (
                    <div key={i} className="closure-notice">
                      <span className="closure-icon">⚠️</span>
                      <span className="closure-notice-body">
                        <span><strong>{joinNames(group.entries)}</strong> — {group.label}</span>
                        {links.length > 0 && (
                          <span className="closure-notice-links">
                            {links.map(({ poolId, pool }) => (
                              <a key={poolId} href={pool.websiteUrl} target="_blank" rel="noopener noreferrer" className="closure-notice-link">
                                {links.length === 1 ? 'View schedule ↗' : `${getPoolName(poolId)} ↗`}
                              </a>
                            ))}
                          </span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            );
          })()}

          {/* Rain advisory banner — Berkeley Marina closed state */}
          {!loading && rainLevel === 'closed' && mode === 'lap' && (
            <button className="rain-advisory-banner" onClick={() => { setRainSheetOpen(true); track('rain_advisory_opened', { level: 'closed' }); }}>
              <span className="rain-advisory-icon">🌧</span>
              <span className="rain-advisory-body">
                <span className="rain-advisory-title">Berkeley Marina — Swimming not advised</span>
                <span className="rain-advisory-sub">Water quality advisory in effect through {formatDateLong(rainAdvisory.advisoryEnds)}</span>
              </span>
              <span className="rain-advisory-chevron">›</span>
            </button>
          )}

          {/* Health warnings — schedule gaps and stale data, grouped by venue */}
          {!loading && healthWarnings.length > 0 && (
            <div className="health-warnings">
              {healthWarnings.map(({ poolIds, type, message }) => (
                <div key={poolIds.join(',')} className={`health-warning health-warning-${type}`}>
                  <span className="health-warning-icon">{type === 'stale' ? '🔴' : '⚠️'}</span>
                  <span>
                    <strong>{getWarningGroupName(poolIds)}</strong> — {message}
                    {(type === 'stale' || type === 'unverified') && (() => {
                      const url = POOLS.find(p => p.id === poolIds[0])?.websiteUrl;
                      return url ? <> · <a href={url} target="_blank" rel="noopener noreferrer" className="health-warning-link">Check website ↗</a></> : null;
                    })()}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Gmail scraper health warning */}
          {!loading && gmailWarning && (
            <div className="health-warnings">
              <div className="health-warning health-warning-amber">
                <span className="health-warning-icon">📧</span>
                <span>{gmailWarning}</span>
              </div>
            </div>
          )}

          {/* Day selector */}
          <div className="day-selector">
            <button className="day-arrow" onClick={() => { const next = Math.max(0, dayOffset-1); setDayOffset(next); track('day_navigated', { direction: 'back', day_offset: next }); }} disabled={dayOffset===0}>‹</button>
            <label className="day-label-wrap" onClick={() => { try { dateInputRef.current?.showPicker(); } catch {} }}>
              <span className="day-label">{getDateLabel(dayOffset)}</span>
              <span className="date-chevron">▾</span>
              <input
                ref={dateInputRef}
                type="date"
                className="date-input-hidden"
                autoComplete="off"
                data-form-type="other"
                data-lpignore="true"
                value={(() => { const d = new Date(); d.setDate(d.getDate() + dayOffset); return dateStr(d); })()}
                min={dateStr(new Date())}
                max={(() => { const d = new Date(); d.setDate(d.getDate() + 13); return dateStr(d); })()}
                onChange={e => {
                  const picked = new Date(e.target.value + 'T00:00:00');
                  const today = new Date(); today.setHours(0,0,0,0);
                  const diff = Math.max(0, Math.min(13, Math.round((picked - today) / 86400000)));
                  setDayOffset(diff);
                  track('date_picker_used', { day_offset: diff });
                }}
              />
            </label>
            <button className="day-arrow" onClick={() => { const next = Math.min(13, dayOffset+1); setDayOffset(next); track('day_navigated', { direction: 'forward', day_offset: next }); }}>›</button>
          </div>

          {/* Schedule list */}
          <div className="schedule-list">
            {loading && <div className="empty-state">Loading schedule…</div>}

            {!loading && fetchError && (
              <div className="empty-state error-state">
                <span>Couldn't load schedule — check your connection.</span>
                <button className="retry-btn" onClick={() => setRetryKey(k => k + 1)}>Retry</button>
              </div>
            )}

            {!loading && !fetchError && grouped.length === 0 && (
              <div className="empty-state">
                {hasHiddenSessionsForMode ? (
                  <>
                    Some pools are hidden.{' '}
                    <button className="empty-state-link" onClick={() => setActiveTab('my-pools')}>
                      Manage in My Pools →
                    </button>
                  </>
                ) : (
                  `No ${mode === 'lap' ? 'lap' : 'family'} swim sessions found for this day.`
                )}
              </div>
            )}

            {!loading && grouped.map(([time, slotSessions]) => (
              <div key={time} className="time-block">
                <div className="time-header">{time}</div>
                {slotSessions.map((s) => {
                  const rowKey = `${s.poolId}-${s.start}-${s.end}-${s.type}`;
                  return (
                  <div key={rowKey} className={`session-row${favSet.has(s.poolId) ? ' session-row-fav' : ''}`}>
                    <div className="session-left">
                      <div className="pool-name">
                        {(() => {
                          const url = POOLS.find(p => p.id === s.poolId)?.websiteUrl;
                          return url
                            ? <a href={url} target="_blank" rel="noopener noreferrer" className="pool-name-link" onClick={() => track('pool_website_opened', { pool: s.poolId })}>{getPoolName(s.poolId)}</a>
                            : getPoolName(s.poolId);
                        })()}
                        {favSet.has(s.poolId) && <span className="session-fav-star">★</span>}
                      </div>
                      <div className="session-meta">
                        {mode !== 'lap' && (
                          <button
                            className="session-type-btn"
                            onClick={() => { const opening = tooltip?.key !== rowKey; setTooltip(opening ? {key:rowKey, type:s.type} : null); if (opening) track('session_type_tooltip_opened', { type: s.type, pool: s.poolId }); }}
                          >
                            {SESSION_TYPES[s.type] || s.type}
                          </button>
                        )}
                      </div>
                      {tooltip?.key===rowKey && (
                        <div className="tooltip-card">
                          <strong>{SESSION_TYPES[s.type]}</strong>
                          <p>{TOOLTIP_TEXT[s.type]}</p>
                          <button className="tooltip-close" onClick={() => setTooltip(null)}>✕</button>
                        </div>
                      )}
                    </div>
                    <div className="session-right">
                      <span className="end-time">{formatTimeRange(s.start, s.end)}</span>
                    </div>
                    {(() => {
                      const mastersNote = mode === 'lap' && hasOverlappingMasters(s) ? 'Shared with Masters swim' : null;
                      const note = [s.notes, mastersNote].filter(Boolean).join(' · ');
                      return note ? <div className="session-note">{note}</div> : null;
                    })()}
                    {s.poolId === 'berkeley-marina' && rainLevel === 'caution' && (
                      <button className="rain-caution-strip" onClick={() => { setRainSheetOpen(true); track('rain_advisory_opened', { level: 'caution' }); }}>
                        <span>🌧</span>
                        <span>Swim with caution in the sailing basin</span>
                        <span className="rain-caution-chevron">›</span>
                      </button>
                    )}
                    {s.poolId === 'berkeley-marina' && rainLevel === 'none' &&
                     rainAdvisory?.forecastHeavyRainDates?.includes(viewDateStr) && (
                      <div className="rain-forecast-strip">
                        <span>🌧</span>
                        <span>Rain predicted {dayOffset === 0 ? 'today' : dayOffset === 1 ? 'tomorrow' : 'this day'} — check rainfall before swimming in the bay</span>
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>
            ))}

            {!loading && !fetchError && inactivePools.length > 0 && grouped.length > 0 && (
              <div className="inactive-pools">
                <div className="inactive-pools-label">No sessions today</div>
                {inactivePools.map(p => (
                  <div key={p.id} className="inactive-pool-row">
                    <span className="inactive-pool-name">{p.name}</span>
                    {p.websiteUrl && (
                      <a href={p.websiteUrl} target="_blank" rel="noopener noreferrer" className="inactive-pool-link">
                        Website ↗
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {/* My Pools tab */}
      {activeTab === 'my-pools' && (
        <MyPools user={user} preferences={preferences} onToggleFavorite={toggleFavorite} onToggleHidden={toggleHidden} onSignIn={() => signInWithPopup(auth, provider)} />
      )}

      {/* Settings tab */}
      {activeTab === 'settings' && <SettingsTab user={user} />}

      {/* Rain advisory detail sheet */}
      {rainSheetOpen && rainAdvisory && (
        <div className="rain-sheet-overlay" onClick={() => setRainSheetOpen(false)}>
          <div className="rain-sheet" onClick={e => e.stopPropagation()}>
            <div className="rain-sheet-header">
              <h2 className="rain-sheet-title">Berkeley Marina — Water Advisory</h2>
              <button className="rain-sheet-close" onClick={() => setRainSheetOpen(false)}>✕</button>
            </div>
            <div className="rain-sheet-scroll">
              <div className="rain-sheet-label">RECENT RAINFALL</div>
              <div className="rain-sheet-rainfall-card">
                <span className="rain-sheet-rain-emoji">🌧</span>
                <div className="rain-sheet-rainfall-info">
                  <div className="rain-sheet-rainfall-date">{formatDateLong(rainAdvisory.lastRainDate)}</div>
                  <div className="rain-sheet-rainfall-sub">{rainAdvisory.rainfallInches} in · {daysAgoText(rainAdvisory.lastRainDate)}</div>
                </div>
                <span className={`rain-sheet-badge rain-sheet-badge-${rainAdvisory.severity}`}>
                  {rainAdvisory.severity === 'heavy' ? 'Heavy rain' : 'Light rain'}
                </span>
              </div>

              <div className="rain-sheet-label">WHAT THIS MEANS</div>
              <p className="rain-sheet-explanation">Storm drain runoff can affect water quality in this enclosed bay. We follow these guidelines:</p>

              <div className={`rain-sheet-tier rain-sheet-tier-red${rainLevel === 'closed' ? ' rain-sheet-tier-active' : ''}`}>
                <span className="rain-sheet-dot rain-sheet-dot-red" />
                <div>
                  <div className="rain-sheet-tier-heading">Days 1–3{rainLevel === 'closed' ? ' — today' : ''}</div>
                  <div className="rain-sheet-tier-text">Swimming not advised</div>
                </div>
              </div>
              <div className={`rain-sheet-tier rain-sheet-tier-amber${rainLevel === 'caution' ? ' rain-sheet-tier-active' : ''}`}>
                <span className="rain-sheet-dot rain-sheet-dot-amber" />
                <div>
                  <div className="rain-sheet-tier-heading">Days 4–5{rainLevel === 'caution' ? ' — today' : ''}</div>
                  <div className="rain-sheet-tier-text">Swim with caution in the sailing basin</div>
                </div>
              </div>

              <div className="rain-sheet-label">Advisory clears</div>
              <div className="rain-sheet-clears">{formatDateLong(rainAdvisory.advisoryEnds)}</div>

              <div className="rain-sheet-label">SOURCES</div>
              <div className="rain-sheet-sources">
                <a href="https://www.ebparks.org/water-quality-stop-light-designations" target="_blank" rel="noopener noreferrer">ebparks.org — Post-rain swim safety (3-day rule) ↗</a>
                <a href="https://www.ebparks.org/natural-resources/water-quality" target="_blank" rel="noopener noreferrer">ebparks.org — Water quality monitoring ↗</a>
                <a href="https://mywaterquality.ca.gov/safe-to-swim/safe-to-swim-maps.html" target="_blank" rel="noopener noreferrer">mywaterquality.ca.gov — CA Safe to Swim map ↗</a>
                <a href="https://baykeeper.org/update/is-there-sewage-pollution-in-the-bay/" target="_blank" rel="noopener noreferrer">baykeeper.org — How rain affects Bay water ↗</a>
                <a href="https://berkeleyca.gov/sites/default/files/documents/AP_Water-Quality-Results_18.pdf" target="_blank" rel="noopener noreferrer">berkeleyca.gov — Aquatic Park water quality results ↗</a>
                <a href="https://healthebay.org/annual-beach-and-river-report-cards-2025-2026/" target="_blank" rel="noopener noreferrer">healthebay.org — Annual Bay beach report card ↗</a>
                <a href="https://www.waterboards.ca.gov/plans_policies/docs/bacteria.pdf" target="_blank" rel="noopener noreferrer">waterboards.ca.gov — Bacteria water quality criteria ↗</a>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Undo toast */}
      {undoToast && (
        <div className="undo-toast">
          <span>{getPoolName(undoToast.poolId)} hidden</span>
          <button className="undo-toast-btn" onClick={undoHide}>Undo</button>
        </div>
      )}

      {/* Tab bar */}
      <div className="tab-bar">
        <button className={`tab ${activeTab==='schedule'?'active':''}`} onClick={() => { setActiveTab('schedule'); track('tab_switched', { tab: 'schedule' }); }}>
          <span className="tab-icon">📅</span>
          <span>Schedule</span>
        </button>
        <button className={`tab ${activeTab==='my-pools'?'active':''}`} onClick={() => { setActiveTab('my-pools'); track('tab_switched', { tab: 'my-pools' }); }}>
          <span className="tab-icon">🏊</span>
          <span>My Pools</span>
        </button>
        <button className={`tab ${activeTab==='settings'?'active':''}`} onClick={() => { setActiveTab('settings'); track('tab_switched', { tab: 'settings' }); }}>
          <span className="tab-icon">⚙️</span>
          <span>Settings</span>
        </button>
      </div>
    </div>
  );
}

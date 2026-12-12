const fmt = {
  bytes: b => b > 1e9 ? (b/1e9).toFixed(1)+'GB' : b > 1e6 ? (b/1e6).toFixed(0)+'MB' : (b/1e3).toFixed(0)+'KB',
  ts:    t => t ? new Date(t*1000).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'}) : '--',
  bitrate: b => b == null ? '--' : b >= 1e6 ? `${(b/1e6).toFixed(2)} Mbps` : `${Math.round(b/1e3)} Kbps`,
  age: s => {
    if (s == null || !Number.isFinite(Number(s))) return '--';
    if (s < 1) return '<1s';
    if (s < 60) return `${Math.round(s)}s`;
    if (s < 3600) return `${Math.round(s/60)}m`;
    return `${(s/3600).toFixed(1)}h`;
  },
};

// ── Status (system KPIs + pipeline chip) ─────────────
let _lastThreads = {};
let _sources = [];
let _notificationRules = [];
let _zonesBySource = {};
let _editingRuleId = null;
let _mediaHealth = null;
let _healthHours = 24;
let _healthSource = '';
let _detectionConfig = null;
let _ntfyConfig = null;
let _archives = [];
const _archiveDrafts = new Map();
let _archivesLoading = false;

function archiveDate(value) {
  return value ? new Date(Number(value) * 1000).toLocaleDateString(undefined, {year:'numeric', month:'short', day:'numeric'}) : '—';
}

function archiveEstimate(camera) {
  const bytes = Number(camera.bytes || 0);
  const count = Number(camera.count || 0);
  if (!bytes || !count) return 'Collecting enough footage for an estimate';
  const interval = Math.max(1, Number(camera.interval || 5));
  const framesPerYear = 365 * (camera.daylight ? 720 : 1440) / interval;
  const annual = bytes / count * framesPerYear;
  const retained = Number(camera.days) > 0
    ? ` · estimated ${fmt.bytes(annual * Number(camera.days) / 365)} at ${camera.days} days`
    : ' · no age limit';
  return `Estimated ${fmt.bytes(annual)} per year${retained}`;
}

function archiveField(labelText, control) {
  const wrap = document.createElement('label');
  wrap.className = 's-archive-field';
  const label = document.createElement('span');
  label.textContent = labelText;
  wrap.append(label, control);
  return wrap;
}

function archiveSelect(value, choices, ariaLabel) {
  const select = document.createElement('select');
  select.setAttribute('aria-label', ariaLabel);
  choices.forEach(([optionValue, label]) => {
    const option = document.createElement('option');
    option.value = String(optionValue);
    option.textContent = label;
    select.appendChild(option);
  });
  select.value = String(value);
  return select;
}

function renderArchives() {
  const root = document.getElementById('archiveCameras');
  if (!root) return;
  root.replaceChildren();
  if (!_archives.length) {
    const empty = document.createElement('div');
    empty.className = 's-archive-empty';
    empty.textContent = 'No cameras configured.';
    root.appendChild(empty);
    return;
  }
  _archives.forEach(camera => {
    const source = _sources.find(item => item.id === camera.id);
    const draft = _archiveDrafts.get(camera.id) || {};
    const current = {...camera, ...draft};
    const card = document.createElement('article');
    card.className = 's-archive-camera';
    const header = document.createElement('div');
    header.className = 's-archive-camera-head';
    const title = document.createElement('div');
    title.className = 's-archive-camera-title';
    const name = document.createElement('strong');
    name.textContent = source?.name || camera.id;
    const id = document.createElement('span');
    id.textContent = camera.id;
    title.append(name);
    if (name.textContent !== camera.id) title.append(id);
    const enabledLabel = document.createElement('label');
    enabledLabel.className = 's-archive-toggle';
    const enabled = document.createElement('input');
    enabled.type = 'checkbox';
    enabled.checked = Boolean(current.enabled);
    enabled.setAttribute('aria-label', `Archive ${source?.name || camera.id}`);
    const enabledText = document.createElement('span');
    enabledText.textContent = 'Archive enabled';
    enabledLabel.append(enabled, enabledText);
    const footageLink = document.createElement('a');
    footageLink.className = 's-archive-link';
    footageLink.href = `/timelapse?camera=${encodeURIComponent(camera.id)}`;
    footageLink.textContent = 'Open timelapse →';
    header.append(title, enabledLabel, footageLink);

    const controls = document.createElement('div');
    controls.className = 's-archive-controls';
    const interval = archiveSelect(current.interval ?? 5, [[1,'Every minute'],[5,'Every 5 minutes'],[10,'Every 10 minutes'],[15,'Every 15 minutes'],[60,'Every hour']], 'Archive interval');
    const resolution = archiveSelect(current.resolution ?? 1080, [[720,'720p'],[1080,'1080p'],[0,'Native resolution']], 'Archive resolution');
    const daylightWrap = document.createElement('label');
    daylightWrap.className = 's-archive-daylight';
    const daylight = document.createElement('input');
    daylight.type = 'checkbox';
    daylight.checked = Boolean(current.daylight);
    daylight.setAttribute('aria-label', 'Archive daylight only');
    const daylightText = document.createElement('span');
    daylightText.textContent = 'Daylight only';
    daylightWrap.append(daylight, daylightText);
    const days = document.createElement('input');
    days.required = true; days.type = 'number'; days.min = '0'; days.max = '36500'; days.step = '1';
    days.value = String(current.days ?? 0); days.inputMode = 'numeric';
    days.setAttribute('aria-label', 'Retention age in days; zero keeps footage indefinitely');
    const limit = document.createElement('input');
    limit.required = true; limit.type = 'number'; limit.min = '1'; limit.max = '10000'; limit.step = '1';
    limit.value = String(current.limit ?? 100); limit.inputMode = 'numeric';
    limit.setAttribute('aria-label', 'Archive storage limit in gigabytes');
    controls.append(
      archiveField('Interval', interval),
      archiveField('Resolution', resolution),
      daylightWrap,
      archiveField('Days (0 = no expiry)', days),
      archiveField('Camera limit (GB)', limit),
    );

    const used = document.createElement('div');
    used.className = 's-archive-used';
    const usedStrong = document.createElement('strong');
    usedStrong.textContent = fmt.bytes(Number(camera.bytes || 0));
    const usedLabel = document.createElement('span');
    usedLabel.textContent = ` of ${Number(camera.limit || 100).toLocaleString()} GB · ${Number(camera.count || 0).toLocaleString()} frames`;
    used.append(usedStrong, usedLabel);
    const bar = document.createElement('div');
    bar.className = 's-archive-bar';
    const fill = document.createElement('span');
    const limitBytes = Math.max(1, Number(camera.limit || 100)) * 1e9;
    fill.style.width = `${Math.min(100, Number(camera.bytes || 0) / limitBytes * 100)}%`;
    bar.appendChild(fill);
    const estimate = document.createElement('div');
    estimate.className = 's-archive-estimate';
    estimate.textContent = archiveEstimate(camera);
    const coverage = document.createElement('div');
    coverage.className = 's-archive-coverage';
    coverage.textContent = `Coverage ${archiveDate(camera.oldest)} — ${archiveDate(camera.newest)}${Number(camera.pending || 0) ? ` · ${Number(camera.pending).toLocaleString()} pending` : ''}`;
    const error = document.createElement('div');
    error.className = 's-archive-error';
    error.textContent = camera.error || '';
    const actions = document.createElement('div');
    actions.className = 's-archive-actions';
    const save = document.createElement('button');
    save.className = 's-btn s-btn-primary'; save.type = 'button'; save.textContent = 'Save archive settings';
    const message = document.createElement('span');
    message.className = 's-save-msg'; message.setAttribute('role', 'status');
    actions.append(save, message);
    card.append(header, controls, used, bar, estimate, coverage, error, actions);
    root.appendChild(card);

    const refreshEstimate = () => {
      const preview = {...camera, enabled:enabled.checked, interval:Number(interval.value), resolution:Number(resolution.value), daylight:daylight.checked, days:Number(days.value), limit:Number(limit.value)};
      estimate.textContent = archiveEstimate(preview);
      usedLabel.textContent = ` of ${Number(limit.value || 0).toLocaleString()} GB · ${Number(camera.count || 0).toLocaleString()} frames`;
      fill.style.width = `${Math.min(100, Number(camera.bytes || 0) / Math.max(1, Number(limit.value || 1) * 1e9) * 100)}%`;
    };
    const rememberDraft = () => {
      _archiveDrafts.set(camera.id, {
        enabled:enabled.checked, interval:Number(interval.value), resolution:Number(resolution.value),
        daylight:daylight.checked, days:days.value, limit:limit.value,
      });
      refreshEstimate();
    };
    [enabled, interval, resolution, daylight, days, limit].forEach(input => input.addEventListener('change', rememberDraft));
    days.addEventListener('input', rememberDraft);
    limit.addEventListener('input', rememberDraft);

    refreshEstimate();
    save.addEventListener('click', async () => {
      if (!days.reportValidity() || !limit.reportValidity()) return;
      const payload = {
        enabled: enabled.checked,
        interval: Number(interval.value),
        resolution: Number(resolution.value),
        daylight: daylight.checked,
        days: Number(days.value),
        limit: Number(limit.value),
      };
      save.disabled = true;
      message.textContent = 'Saving…'; message.className = 's-save-msg';
      try {
        const response = await fetch(`/api/archive/${encodeURIComponent(camera.id)}`, {
          method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `Unable to save (${response.status})`);
        _archives = _archives.map(item => item.id === camera.id ? {...item, ...payload, ...result} : item);
        _archiveDrafts.delete(camera.id);
        const archiveMessage = document.getElementById('archiveMsg');
        archiveMessage.textContent = `Saved ${source?.name || camera.id}`;
        archiveMessage.className = 's-save-msg ok';
        renderArchives();
      } catch (err) {
        message.textContent = err.message; message.className = 's-save-msg err';
      } finally { save.disabled = false; }
    });
  });
}

const budgetForm = document.getElementById('archiveBudget');
const budgetField = document.getElementById('archiveMax');
const budgetButton = budgetForm.querySelector('button');
const budgetMsg = document.getElementById('budgetMsg');
let budgetEdited = false;
let budgetUsed = 0;

function showBudget({bytes, limit}) {
  budgetUsed = bytes;
  if (!budgetEdited) budgetField.value = limit;
  budgetField.disabled = budgetButton.disabled = false;
  document.getElementById('archiveTotal').textContent = fmt.bytes(bytes) +
    (limit ? ' used of ' + limit.toLocaleString() + ' GB' : ' used · No shared limit');
  const bar = budgetForm.querySelector('.s-archive-bar');
  bar.hidden = !limit;
  bar.firstElementChild.style.width = limit ? Math.min(100, bytes / (limit * 1e9) * 100) + '%' : '0';
}

budgetField.addEventListener('input', () => {
  budgetEdited = true;
  budgetMsg.textContent = '';
});
budgetForm.addEventListener('submit', async event => {
  event.preventDefault();
  const limit = budgetField.valueAsNumber;
  if (limit && limit * 1e9 < budgetUsed &&
      !confirm('This limit will permanently remove the oldest timelapse stills across cameras. Save the limit?')) return;
  budgetField.disabled = budgetButton.disabled = true;
  try {
    const response = await fetch('/api/settings/archive-storage', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({limit}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not save limit');
    budgetEdited = false;
    showBudget(data);
    budgetMsg.textContent = 'Saved';
    budgetMsg.className = 's-save-msg ok';
  } catch (error) {
    budgetMsg.textContent = error.message;
    budgetMsg.className = 's-save-msg err';
  } finally {
    budgetField.disabled = budgetButton.disabled = false;
  }
});

async function loadArchives() {
  const root = document.getElementById('archiveCameras');
  if (!root || _archivesLoading) return;
  _archivesLoading = true;
  try {
    const response = await fetch('/api/archive', {cache:'no-store'});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Unable to load archives (${response.status})`);
    _archives = data.cameras || [];
    showBudget(data.storage);
    root.classList.remove('s-archive-error');
    renderArchives();
    document.getElementById('archiveMsg').textContent = '';
  } catch (error) {
    root.textContent = error.message || 'Unable to load camera archives.';
    root.classList.add('s-archive-error');
  } finally {
    _archivesLoading = false;
  }
}

async function loadStatus() {
  const d = await fetch('/api/settings/status',{cache:'no-store'}).then(r=>r.json()).catch(()=>({}));

  // Disk KPI
  if (d.disk) {
    document.getElementById('diskFree').textContent  = fmt.bytes(d.disk.free);
    const pct = Math.round(d.disk.used / d.disk.total * 100);
    document.getElementById('diskUsedPct').textContent = `of ${fmt.bytes(d.disk.total)} · ${pct}% used`;
  }

  // Footage KPI
  const total = Object.values(d.source_sizes||{}).reduce((a,b)=>a+b,0);
  document.getElementById('videoSize').textContent = fmt.bytes(total);
  document.getElementById('segCount').textContent  = (d.segments||0).toLocaleString();

  // Pipeline KPI + chip
  const threads   = d.recording_threads || {};
  const deadCams  = Object.entries(threads).filter(([,alive])=>!alive).map(([id])=>id);
  const yoloOk    = d.yolo_connected;
  const bfDone    = d.backfill_pending === 0;
  const invalid   = d.backfill_ignored_invalid || 0;
  const ignoredText = invalid > 0 ? ` · ignored ${invalid} invalid frames` : '';
  const anyDead   = deadCams.length > 0;

  const healthEl  = document.getElementById('pipelineHealth');
  const subEl     = document.getElementById('pipelineSub');
  const chipEl    = document.getElementById('pipelineChip');
  const chipTxt   = document.getElementById('pipelineText');

  let healthClass, healthText, subText, chipClass;
  if (anyDead) {
    healthClass = 'dead'; healthText = `${deadCams.length} cam offline`;
    subText = deadCams.join(', ');
    chipClass = 'dead'; chipTxt.textContent = `${deadCams.length} cam offline`;
  } else if (!yoloOk) {
    healthClass = 'warn'; healthText = 'Detection offline';
    subText = 'AI detection paused — check logs';
    chipClass = 'warn'; chipTxt.textContent = 'Detection offline';
  } else if (!bfDone && d.backfill_pending > 0) {
    healthClass = 'warn'; healthText = 'Processing';
    subText = `${d.backfill_pending} clips queued for detection${ignoredText} · last event ${fmt.ts(d.latest_event_ts)}`;
    chipClass = 'warn'; chipTxt.textContent = `Processing: ${d.backfill_pending} frames`;
  } else {
    healthClass = 'ok'; healthText = 'Healthy';
    subText = `Detection active · all clips tagged${ignoredText} · last event ${fmt.ts(d.latest_event_ts)}`;
    chipClass = ''; chipTxt.textContent = 'All systems healthy';
  }

  healthEl.textContent = healthText;
  healthEl.className   = 's-kpi-value ' + healthClass;
  subEl.textContent    = subText;
  chipEl.hidden = false;
  chipEl.className = 's-pipeline-chip ' + chipClass;

  // Per-camera disk bars
  const sizes = document.getElementById('sourceSizes');
  sizes.innerHTML = '';
  for (const [src, bytes] of Object.entries(d.source_sizes||{}).sort((a,b)=>b[1]-a[1])) {
    const row = document.createElement('div');
    row.className = 's-source-row';
    const pct = d.disk?.total ? Math.round(bytes/d.disk.total*100) : 0;
    const label = document.createElement('span');
    label.className = 's-source-name';
    label.textContent = sourceName(src);
    const bar = document.createElement('div');
    bar.className = 's-source-bar';
    const fill = document.createElement('div');
    fill.className = 's-source-fill';
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    const size = document.createElement('span');
    size.className = 's-source-bytes';
    size.textContent = fmt.bytes(bytes);
    row.append(label, bar, size);
    sizes.appendChild(row);
  }

  _lastThreads = threads;
  // Refresh camera status dots without full reload
  document.querySelectorAll('[data-cam-dot]').forEach(dot => {
    const id    = dot.dataset.camDot;
    const alive = threads[id];
    dot.className = 's-cam-dot' + (alive === true ? ' live' : alive === false ? ' dead' : '');
  });
}

// ── Media health ─────────────────────────────────────
function healthSourceName(sourceId) {
  const source = (_mediaHealth?.sources || _sources).find(s => s.id === sourceId);
  return source?.name || sourceId || 'System';
}

function sourceRecordMode(sourceId) {
  const source = (_mediaHealth?.sources || _sources).find(s => s.id === sourceId);
  return source?.record_mode || 'continuous';
}

function healthState(row) {
  if (!row?.ts) return { cls:'warn', label:'Collecting' };
  const sampleAge = Date.now()/1000 - Number(row.ts || 0);
  // Live-only cameras have no stamper/recorder BY DESIGN, and their relay
  // path is pulled ON DEMAND — it drops to not-ready the moment the last
  // wall viewer leaves. Idle is not offline: without probing the camera we
  // cannot distinguish "nobody watching" from "camera down", so claim
  // neither. Green = streaming right now; neutral = idle.
  if (sourceRecordMode(row.source_id) === 'live_only') {
    if (sampleAge > 60) return { cls:'dead', label:'Offline' };
    if (row.raw_ready) return { cls:'ok', label:'Live-only' };
    return { cls:'', label:'Live-only' };
  }
  const stamper = row.stamper || {};
  const stamperAge = Date.now()/1000 - Number(stamper.updated_at || 0);
  const dead = sampleAge > 60
    || !row.raw_ready || !row.stamped_ready || !row.recorder_thread_alive;
  if (dead) return { cls:'dead', label:'Offline' };
  const warn = row.hls_age_seconds == null
    || Number(row.hls_age_seconds) > 5
    || Number(row.consecutive_failures) > 0
    || stamper.status !== 'live'
    || stamperAge > 45;
  return warn ? { cls:'warn', label:'Degraded' } : { cls:'ok', label:'Healthy' };
}

function renderHealthTable() {
  const body = document.getElementById('healthTable');
  if (!body) return;
  const rows = Object.values(_mediaHealth?.current || {});
  body.innerHTML = '';
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="7" class="s-health-empty">Collecting media health data.</td></tr>';
    return;
  }
  rows.sort((a,b) => healthSourceName(a.source_id).localeCompare(healthSourceName(b.source_id)));
  rows.forEach(row => {
    const state = healthState(row);
    const stamper = row.stamper || {};
    const maxrate = Number(row.maxrate_bps || 0);
    const stamped = Number(row.stamped_bitrate_bps || 0);
    const cap = maxrate && stamped ? Math.round(stamped/maxrate*100) : null;
    const resolution = stamper.width && stamper.height ? `${stamper.width}×${stamper.height}` : '--';
    const fps = stamper.fps ? `${Number(stamper.fps).toFixed(0)} fps` : '';
    const liveOnly = sourceRecordMode(row.source_id) === 'live_only';
    const recorderIssue = liveOnly ? 'live-only'
      : Number(row.consecutive_failures) > 0
      ? `${row.consecutive_failures} failures`
      : row.recorder_thread_alive ? 'running' : 'stopped';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><span class="s-health-camera"></span></td>
      <td><span class="s-health-state ${state.cls}">${state.label}</span></td>
      <td><span class="s-health-metric">${stamper.active_encoder || '--'}</span><span class="s-health-detail">${resolution}${fps ? ' · '+fps : ''}</span></td>
      <td><span class="s-health-metric">${fmt.bitrate(row.raw_bitrate_bps)}</span><span class="s-health-detail">${row.raw_ready ? (liveOnly ? 'streaming (on demand)' : 'relay ready') : (liveOnly ? 'idle — streams on demand' : 'relay offline')}</span></td>
      <td><span class="s-health-metric">${liveOnly ? '--' : fmt.bitrate(row.stamped_bitrate_bps)}</span><span class="s-health-detail">${liveOnly ? 'live-only' : cap == null ? (row.stamped_ready ? 'relay ready' : 'relay offline') : `${cap}% of ${fmt.bitrate(maxrate)}`}</span></td>
      <td><span class="s-health-metric">${liveOnly ? '--' : fmt.age(row.hls_age_seconds)}</span><span class="s-health-detail">${liveOnly ? 'live-only' : row.hls_age_seconds != null && Number(row.hls_age_seconds) <= 5 ? 'fresh' : 'stale'}</span></td>
      <td><span class="s-health-metric">${row.recorder_codec || '--'}</span><span class="s-health-detail">${recorderIssue}</span></td>`;
    ['Camera','State','Encoder','Raw','Stamped','HLS','Recorder'].forEach((label,index) => {
      tr.children[index].dataset.label = label;
    });
    tr.querySelector('.s-health-camera').textContent = healthSourceName(row.source_id);
    body.appendChild(tr);
  });
}

function populateHealthSources() {
  const select = document.getElementById('healthSource');
  if (!select) return;
  const sources = _mediaHealth?.sources || [];
  const previous = _healthSource || select.value;
  select.innerHTML = '';
  sources.forEach(source => {
    const option = document.createElement('option');
    option.value = source.id;
    option.textContent = source.name || source.id;
    select.appendChild(option);
  });
  _healthSource = sources.some(s => s.id === previous) ? previous : (sources[0]?.id || '');
  select.value = _healthSource;
}

function renderHealthEvents() {
  const list = document.getElementById('healthEvents');
  if (!list) return;
  const events = (_mediaHealth?.events || [])
    .filter(event => !_healthSource || event.source_id === _healthSource)
    .slice(0, 20);
  list.innerHTML = '';
  if (!events.length) {
    const empty = document.createElement('div');
    empty.className = 's-health-empty';
    empty.textContent = 'No incidents recorded in this range.';
    list.appendChild(empty);
    return;
  }
  events.forEach(event => {
    const row = document.createElement('div');
    row.className = `s-health-event ${event.severity || 'info'}`;
    const dot = document.createElement('span');
    dot.className = 's-health-event-dot';
    const main = document.createElement('div');
    main.className = 's-health-event-main';
    const source = document.createElement('span');
    source.className = 's-health-event-source';
    source.textContent = healthSourceName(event.source_id);
    const message = document.createElement('span');
    message.textContent = event.message;
    main.append(source, message);
    const when = document.createElement('time');
    when.className = 's-health-event-time';
    when.dateTime = new Date(event.ts*1000).toISOString();
    when.textContent = new Date(event.ts*1000).toLocaleString(undefined, {
      month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'
    });
    row.append(dot, main, when);
    list.appendChild(row);
  });
}

function drawHealthChart() {
  const canvas = document.getElementById('healthChart');
  const empty = document.getElementById('healthChartEmpty');
  if (!canvas || !empty) return;
  const points = (_mediaHealth?.series || []).filter(p => p.source_id === _healthSource);
  const usable = points.filter(p => p.raw_bitrate_bps != null || p.stamped_bitrate_bps != null);
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  canvas.width = Math.max(1, Math.round(rect.width*dpr));
  canvas.height = Math.max(1, Math.round(rect.height*dpr));
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr,dpr);
  ctx.clearRect(0,0,rect.width,rect.height);
  if (usable.length < 2) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  const styles = getComputedStyle(document.documentElement);
  const colors = {
    grid: styles.getPropertyValue('--line-soft').trim() || '#282a31',
    text: styles.getPropertyValue('--txt-3').trim() || '#7c808b',
    raw: '#5da9e9',
    stamped: styles.getPropertyValue('--green').trim() || '#4ec98a',
    incident: styles.getPropertyValue('--red').trim() || '#e25c4c',
  };
  const pad = {left:52,right:12,top:12,bottom:28};
  const width = rect.width-pad.left-pad.right;
  const height = rect.height-pad.top-pad.bottom;
  const now = Number(_mediaHealth.generated_at || Date.now()/1000);
  const start = now-_healthHours*3600;
  const values = usable.flatMap(p => [p.raw_bitrate_bps,p.stamped_bitrate_bps]).filter(Number.isFinite);
  const maxValue = Math.max(1e6, Math.max(...values)*1.15);
  const x = ts => pad.left + Math.max(0,Math.min(1,(ts-start)/(now-start)))*width;
  const y = value => pad.top + height - Math.max(0,Math.min(1,value/maxValue))*height;

  ctx.font = '10px "IBM Plex Mono", monospace';
  ctx.fillStyle = colors.text;
  ctx.strokeStyle = colors.grid;
  ctx.lineWidth = 1;
  for (let i=0;i<=4;i++) {
    const yy = pad.top + height*i/4;
    ctx.beginPath(); ctx.moveTo(pad.left,yy); ctx.lineTo(rect.width-pad.right,yy); ctx.stroke();
    const value = maxValue*(1-i/4);
    ctx.fillText(value >= 1e6 ? `${(value/1e6).toFixed(1)}M` : `${Math.round(value/1e3)}K`, 4, yy+3);
  }
  for (let i=0;i<=4;i++) {
    const xx = pad.left + width*i/4;
    const ts = start+(now-start)*i/4;
    const label = _healthHours >= 168
      ? new Date(ts*1000).toLocaleDateString(undefined,{weekday:'short'})
      : new Date(ts*1000).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'});
    const measured = ctx.measureText(label).width;
    ctx.fillText(label, Math.max(pad.left,Math.min(rect.width-pad.right-measured,xx-measured/2)), rect.height-8);
  }

  const events = (_mediaHealth.events || []).filter(e => e.source_id === _healthSource);
  ctx.strokeStyle = colors.incident;
  ctx.globalAlpha = 0.45;
  events.forEach(event => {
    const xx = x(event.ts);
    ctx.beginPath(); ctx.moveTo(xx,pad.top); ctx.lineTo(xx,pad.top+height); ctx.stroke();
  });
  ctx.globalAlpha = 1;

  function line(field,color) {
    let drawing = false;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    usable.forEach(point => {
      const value = Number(point[field]);
      if (!Number.isFinite(value)) { drawing = false; return; }
      const px=x(Number(point.ts)), py=y(value);
      if (!drawing) { ctx.moveTo(px,py); drawing=true; } else ctx.lineTo(px,py);
    });
    ctx.stroke();
  }
  line('raw_bitrate_bps',colors.raw);
  line('stamped_bitrate_bps',colors.stamped);
}

// Ordering token: the 30s poll, the refresh button, and the hours switcher
// can overlap — a slow older response must not overwrite a newer one.
let _healthSeq = 0;

async function loadMediaHealth() {
  const seq = ++_healthSeq;
  const updated = document.getElementById('healthUpdated');
  const button = document.getElementById('healthRefreshBtn');
  if (button) button.disabled = true;
  const query = new URLSearchParams({hours:String(_healthHours)});
  const response = await fetch(`/api/settings/media-health?${query}`, {cache:'no-store'}).catch(()=>null);
  if (seq !== _healthSeq) return;   // superseded — the newer call owns the UI
  if (!response?.ok) {
    if (updated) updated.textContent = 'Unavailable';
    if (button) button.disabled = false;
    return;
  }
  const payload = await response.json().catch(() => null);
  if (seq !== _healthSeq || !payload) {
    if (button && seq === _healthSeq) button.disabled = false;
    return;
  }
  _mediaHealth = payload;
  if (updated) updated.textContent = `Updated ${fmt.age(Date.now()/1000-_mediaHealth.generated_at)} ago`;
  populateHealthSources();
  renderHealthTable();
  renderHealthEvents();
  drawHealthChart();
  if (button) button.disabled = false;
}

document.getElementById('healthRefreshBtn')?.addEventListener('click', loadMediaHealth);
document.getElementById('healthSource')?.addEventListener('change', event => {
  _healthSource = event.target.value;
  renderHealthEvents();
  drawHealthChart();
});
document.querySelectorAll('[data-health-hours]').forEach(button => {
  button.addEventListener('click', () => {
    _healthHours = Number(button.dataset.healthHours);
    document.querySelectorAll('[data-health-hours]').forEach(item => {
      item.classList.toggle('active', item === button);
    });
    loadMediaHealth();
  });
});
let _healthResizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(_healthResizeTimer);
  _healthResizeTimer = setTimeout(drawHealthChart, 100);
});

// ── Cameras ───────────────────────────────────────────
const renameCameraDialog = document.getElementById('renameCameraDialog');
const renameCameraForm = document.getElementById('renameCameraForm');
const renameCameraInput = document.getElementById('renameCameraName');
let _renamingSourceId = null;

function openCameraRename(source) {
  _renamingSourceId = source.id;
  renameCameraInput.value = source.name || source.id;
  const msg = document.getElementById('renameCameraMsg');
  msg.textContent = '';
  msg.className = 's-save-msg';
  renameCameraDialog.showModal();
  requestAnimationFrame(() => { renameCameraInput.focus(); renameCameraInput.select(); });
}

document.getElementById('cancelRenameCamera')?.addEventListener('click', () => {
  renameCameraDialog.close();
});

renameCameraDialog?.addEventListener('close', () => {
  _renamingSourceId = null;
});

renameCameraForm?.addEventListener('submit', async event => {
  event.preventDefault();
  if (!_renamingSourceId) return;
  const name = renameCameraInput.value.trim();
  const msg = document.getElementById('renameCameraMsg');
  const save = document.getElementById('saveRenameCamera');
  if (!name) {
    msg.textContent = 'Enter a name';
    msg.className = 's-save-msg err';
    renameCameraInput.focus();
    return;
  }
  save.disabled = true;
  msg.textContent = 'Saving…';
  msg.className = 's-save-msg';
  let response;
  let result;
  try {
    response = await fetch('/api/sources/' + encodeURIComponent(_renamingSourceId), {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name}),
    });
    result = await response.json().catch(() => ({}));
  } catch (_error) {
    save.disabled = false;
    msg.textContent = 'Unable to reach Wanyard';
    msg.className = 's-save-msg err';
    return;
  }
  save.disabled = false;
  if (!response.ok) {
    msg.textContent = result.error || `Unable to rename camera (${response.status})`;
    msg.className = 's-save-msg err';
    return;
  }
  renameCameraDialog.close();
  await loadCameras();
  loadStatus();
  loadMediaHealth();
  loadCleanupConfig();
  loadNotificationRules();
});

function chooseCameraRemoval(source) {
  const dialog = document.getElementById('removeCameraDialog');
  document.getElementById('removeCameraName').textContent = source.name || source.id;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue), {once:true});
  });
}

async function loadCameras() {
  const d = await fetch('/api/sources',{cache:'no-store'}).then(r=>r.json()).catch(()=>({sources:[]}));
  _sources = d.sources || [];
  const list = document.getElementById('cameraList');
  const cleanupSel = document.getElementById('cleanupSource');
  list.innerHTML = '';
  cleanupSel.innerHTML = '<option value="">All cameras</option>';

  for (const s of _sources) {
    const alive  = _lastThreads[s.id];
    const dotCls = alive === true ? 'live' : alive === false ? 'dead' : '';

    const row = document.createElement('div');
    row.className = 's-cam-row';
    const dot = document.createElement('span');
    dot.className = `s-cam-dot ${dotCls}`;
    dot.dataset.camDot = s.id;
    const info = document.createElement('div');
    info.className = 's-cam-info';
    const name = document.createElement('div');
    name.className = 's-cam-name';
    name.textContent = s.name || s.id;
    const meta = document.createElement('div');
    meta.className = 's-cam-meta';
    meta.textContent = s.id + (s.record_mode === 'live_only' ? ' · live-only' : '');
    info.append(name, meta);
    row.append(dot, info);
    if (s.mutable) {
      const actions = document.createElement('div');
      actions.className = 's-cam-actions';
      const edit = document.createElement('button');
      edit.className = 's-cam-edit';
      edit.type = 'button';
      edit.dataset.rename = s.id;
      edit.title = `Rename ${s.name || s.id}`;
      edit.setAttribute('aria-label', 'Rename camera');
      edit.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M9.9 1.8l2.3 2.3-7.1 7.1-3 .7.7-3 7.1-7.1Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>';
      const remove = document.createElement('button');
      remove.className = 's-cam-remove';
      remove.type = 'button';
      remove.dataset.del = s.id;
      remove.title = `Remove ${s.name || s.id}`;
      remove.setAttribute('aria-label', 'Remove camera');
      remove.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2.5 2.5l9 9M11.5 2.5l-9 9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
      actions.append(edit, remove);
      row.appendChild(actions);
    }
    list.appendChild(row);

    const opt = document.createElement('option');
    opt.value = s.id; opt.textContent = s.name || s.id;
    cleanupSel.appendChild(opt);
  }

  list.querySelectorAll('[data-rename]').forEach(btn => {
    btn.addEventListener('click', () => {
      const source = _sources.find(item => item.id === btn.dataset.rename);
      if (source) openCameraRename(source);
    });
  });

  list.querySelectorAll('[data-del]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const source = _sources.find(item => item.id === btn.dataset.del);
      if (!source) return;
      const choice = await chooseCameraRemoval(source);
      if (choice !== 'keep' && choice !== 'purge') return;
      btn.disabled = true;
      // Removing a recorder and purging its metadata can take several seconds.
      // Reflect the confirmed choice immediately; reload the authoritative list
      // below if the server says the camera itself was not removed.
      btn.closest('.s-cam-row')?.remove();
      let response;
      let result;
      try {
        response = await fetch('/api/sources/'+encodeURIComponent(source.id), {
          method:'DELETE',
          headers:{'Content-Type':'application/json'},
          body:JSON.stringify({delete_recordings: choice === 'purge'}),
        });
        result = await response.json().catch(()=>({}));
      } catch (_error) {
        alert('Unable to reach Wanyard while removing this camera');
        await loadCameras();
        return;
      }
      if (!response.ok) {
        alert(result.error || `Unable to remove camera (${response.status})`);
        if (!result.camera_removed) {
          await loadCameras();
          return;
        }
      }
      await Promise.all([loadCameras(), loadStatus()]);
      loadNotificationRules();
      loadMediaHealth();
    });
  });

  populateNotifySources();
  renderNotificationRules();
}

// ── Add camera drawer ─────────────────────────────────
const showAddBtn   = document.getElementById('showAddBtn');
const cancelAddBtn = document.getElementById('cancelAddBtn');
const drawer       = document.getElementById('addCameraDrawer');

function openDrawer()  { drawer.hidden = false; showAddBtn.hidden = true; }
function closeDrawer() {
  drawer.hidden = true;
  showAddBtn.hidden = false;
  document.getElementById('newName').value = '';
  document.getElementById('newUrl').value  = '';
  document.getElementById('testThumb').hidden = true;
  document.getElementById('testMsg').textContent = '';
  document.getElementById('testMsg').className = 's-test-msg';
  document.getElementById('addBtn').disabled = true;
}

showAddBtn.addEventListener('click', openDrawer);
cancelAddBtn.addEventListener('click', closeDrawer);

// Test
document.getElementById('testBtn').addEventListener('click', async () => {
  const url = document.getElementById('newUrl').value.trim();
  const msg = document.getElementById('testMsg');
  const thumb = document.getElementById('testThumb');
  const addBtn = document.getElementById('addBtn');
  if (!url) { msg.textContent = 'Enter a URL first'; msg.className = 's-test-msg err'; return; }
  msg.textContent = 'Connecting…'; msg.className = 's-test-msg';
  thumb.hidden = true; addBtn.disabled = true;
  try {
    const r = await fetch('/api/settings/camera/test',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url})});
    if (r.ok) {
      const blob = await r.blob();
      thumb.src = URL.createObjectURL(blob); thumb.hidden = false;
      msg.textContent = 'Connection OK'; msg.className = 's-test-msg ok';
      addBtn.disabled = false;
    } else {
      const e = await r.json().catch(()=>({}));
      msg.textContent = e.error || `Error ${r.status}`; msg.className = 's-test-msg err';
    }
  } catch { msg.textContent = 'Network error'; msg.className = 's-test-msg err'; }
});

// Add
document.getElementById('addBtn').addEventListener('click', async () => {
  const name = document.getElementById('newName').value.trim();
  const url  = document.getElementById('newUrl').value.trim();
  if (!name || !url) return;
  const r = await fetch('/api/sources',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,url})});
  if (r.ok) { closeDrawer(); loadCameras().then(() => { loadNotificationRules(); }); }
});

// ── ntfy push delivery ───────────────────────────────
function ntfyFormBody(extra = {}) {
  const body = {
    enabled: document.getElementById('ntfyEnabled').checked,
    server: document.getElementById('ntfyServer').value.trim(),
    topic: document.getElementById('ntfyTopic').value.trim(),
    base_url: document.getElementById('ntfyBaseUrl').value.trim(),
    include_thumbnail: document.getElementById('ntfyThumbnail').checked,
    ...extra,
  };
  const token = document.getElementById('ntfyToken').value.trim();
  if (token) body.token = token;
  return body;
}

function renderNtfyConfig(config) {
  _ntfyConfig = config || {};
  document.getElementById('ntfyEnabled').checked = !!config?.enabled;
  document.getElementById('ntfyTopic').value = config?.topic || '';
  document.getElementById('ntfyServer').value = config?.server || 'https://ntfy.sh';
  document.getElementById('ntfyBaseUrl').value = config?.base_url || location.origin;
  document.getElementById('ntfyThumbnail').checked = config?.include_thumbnail !== false;
  const token = document.getElementById('ntfyToken');
  token.value = '';
  token.placeholder = config?.token_set ? 'Saved — enter a replacement' : 'Optional';
  document.getElementById('ntfyClearTokenBtn').hidden = !config?.token_set;

  const status = document.getElementById('ntfyStatus');
  const delivery = config?.status || {};
  if (delivery.last_error) {
    status.textContent = `Delivery error: ${delivery.last_error}`;
    status.className = 's-ntfy-status err';
  } else if (!config?.enabled) {
    status.textContent = 'Configured but paused — test messages still work.';
    status.className = 's-ntfy-status';
  } else if (delivery.last_delivered_at) {
    status.textContent = `Active · last delivered ${notificationAgeText(delivery.last_delivered_at)}`;
    status.className = 's-ntfy-status ok';
  } else {
    status.textContent = 'Active · waiting for the next matching detection.';
    status.className = 's-ntfy-status ok';
  }
  renderNotificationRules();
}

function notificationAgeText(ts) {
  const seconds = Math.max(0, Date.now()/1000 - Number(ts || 0));
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s ago`;
  if (seconds < 3600) return `${Math.round(seconds/60)}m ago`;
  return `${Math.round(seconds/3600)}h ago`;
}

async function loadNtfyConfig() {
  const config = await fetch('/api/settings/ntfy', {cache:'no-store'})
    .then(r => r.json())
    .catch(() => null);
  if (config && !config.error) renderNtfyConfig(config);
}

async function saveNtfyConfig({ test = false, extra = {} } = {}) {
  const msg = document.getElementById('ntfyMsg');
  const save = document.getElementById('ntfySaveBtn');
  const testBtn = document.getElementById('ntfyTestBtn');
  msg.textContent = test ? 'Saving and sending…' : 'Saving…';
  msg.className = 's-save-msg';
  save.disabled = true;
  testBtn.disabled = true;
  const endpoint = test ? '/api/settings/ntfy/test' : '/api/settings/ntfy';
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify(ntfyFormBody(extra)),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      msg.textContent = data.error || `Error ${response.status}`;
      msg.className = 's-save-msg err';
      return false;
    }
    renderNtfyConfig(test ? data.settings : data);
    msg.textContent = test
      ? 'Test sent — check the subscribed device.'
      : 'Saved. New matching detections will use these settings.';
    msg.className = 's-save-msg ok';
    return true;
  } catch {
    msg.textContent = 'Network error';
    msg.className = 's-save-msg err';
    return false;
  } finally {
    save.disabled = false;
    testBtn.disabled = false;
  }
}

document.getElementById('ntfySaveBtn').addEventListener('click', () => {
  saveNtfyConfig();
});
document.getElementById('ntfyTestBtn').addEventListener('click', () => {
  saveNtfyConfig({test:true});
});
document.getElementById('ntfyRegenerateBtn').addEventListener('click', () => {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const suffix = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  document.getElementById('ntfyTopic').value = `wanyard-${suffix}`;
  const msg = document.getElementById('ntfyMsg');
  msg.textContent = 'New topic generated — subscribe to it, then save.';
  msg.className = 's-save-msg';
});
document.getElementById('ntfyClearTokenBtn').addEventListener('click', async () => {
  if (await saveNtfyConfig({extra:{clear_token:true}})) {
    document.getElementById('ntfyMsg').textContent = 'Saved token removed.';
  }
});

// ── Notification rules ───────────────────────────────
const showNotifyBtn   = document.getElementById('showNotifyBtn');
const cancelNotifyBtn = document.getElementById('cancelNotifyBtn');
const notifyDrawer    = document.getElementById('notificationDrawer');

function sourceName(sourceId) {
  const source = _sources.find(s => s.id === sourceId);
  return source?.name || sourceId || 'Unknown camera';
}

function classesText(classes) {
  if (!Array.isArray(classes) || classes.length === 0) return 'All objects';
  return classes.join(', ');
}

function cooldownText(seconds) {
  const s = Math.max(0, parseInt(seconds || 0, 10));
  if (!s) return 'No cooldown';
  if (s % 3600 === 0) return `${s / 3600}h cooldown`;
  if (s % 60 === 0) return `${s / 60}m cooldown`;
  return `${s}s cooldown`;
}

function zoneNameForRule(rule) {
  const ref = rule.zone_ref || 'whole_frame';
  if (ref === 'whole_frame') return 'Whole frame';
  if (ref === 'all_activity_areas') return 'All activity areas';
  if (ref.startsWith('zone:')) {
    const uid = ref.slice(5);
    const zone = (_zonesBySource[rule.source_id] || []).find(z => z.uid === uid);
    return zone?.name || 'Missing area';
  }
  return ref;
}

async function loadZonesForSource(sourceId, force = false) {
  if (!sourceId) return [];
  if (!force && _zonesBySource[sourceId]) return _zonesBySource[sourceId];
  const p = new URLSearchParams({ source: sourceId });
  const d = await fetch(`/api/video/zones?${p}`, { cache:'no-store' })
    .then(r => r.json())
    .catch(() => ({ zones: [] }));
  _zonesBySource[sourceId] = (d.zones || []).filter(z =>
    z.enabled !== false && ["activity_area", "vehicle_event"].includes(z.type || "activity_area")
  );
  return _zonesBySource[sourceId];
}

function populateNotifySources(selectedSource) {
  const sel = document.getElementById('notifySource');
  if (!sel) return;
  const current = selectedSource || sel.value || _sources[0]?.id || '';
  sel.innerHTML = '';
  if (!_sources.length) {
    const opt = document.createElement('option');
    opt.value = ''; opt.textContent = 'No cameras';
    sel.appendChild(opt);
    if (showNotifyBtn) showNotifyBtn.disabled = true;
    return;
  }
  if (showNotifyBtn) showNotifyBtn.disabled = false;
  _sources.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name || s.id;
    sel.appendChild(opt);
  });
  sel.value = _sources.some(s => s.id === current) ? current : _sources[0].id;
}

async function populateNotifyZones(sourceId, selectedRef = 'whole_frame') {
  const sel = document.getElementById('notifyZone');
  if (!sel) return;
  sel.disabled = true;
  sel.innerHTML = '';
  const base = [
    ['whole_frame', 'Whole frame'],
    ['all_activity_areas', 'All activity areas'],
  ];
  base.forEach(([value, label]) => {
    const opt = document.createElement('option');
    opt.value = value; opt.textContent = label;
    sel.appendChild(opt);
  });
  const zones = await loadZonesForSource(sourceId, true);
  zones.forEach(z => {
    if (!z.uid) return;
    const opt = document.createElement('option');
    opt.value = `zone:${z.uid}`;
    opt.textContent = z.name || `Area ${z.id}`;
    sel.appendChild(opt);
  });
  const values = new Set([...sel.options].map(o => o.value));
  let hasSelected = selectedRef && values.has(selectedRef);
  if (selectedRef && !hasSelected) {
    const opt = document.createElement('option');
    opt.value = selectedRef;
    opt.textContent = 'Missing area';
    opt.disabled = true;
    sel.appendChild(opt);
    hasSelected = true;
  }
  sel.value = hasSelected ? selectedRef : 'whole_frame';
  sel.disabled = false;
}

async function loadNotificationRules() {
  const d = await fetch('/api/notifications/rules', { cache:'no-store' })
    .then(r => r.json())
    .catch(() => ({ rules: [] }));
  _notificationRules = d.rules || [];
  const sources = [...new Set(_notificationRules.map(r => r.source_id).filter(Boolean))];
  await Promise.all(sources.map(sourceId => loadZonesForSource(sourceId)));
  renderNotificationRules();
}

function renderNotificationRules() {
  const list = document.getElementById('notificationRules');
  const count = document.getElementById('notificationCount');
  if (!list) return;
  list.innerHTML = '';
  if (count) count.textContent = `${_notificationRules.length} rule${_notificationRules.length === 1 ? '' : 's'}`;

  if (!_notificationRules.length) {
    const empty = document.createElement('div');
    empty.className = 's-rule-empty';
    empty.textContent = 'No notification rules.';
    list.appendChild(empty);
    return;
  }

  _notificationRules.forEach(rule => {
    const row = document.createElement('div');
    row.className = 's-rule-row' + (rule.enabled ? '' : ' is-paused');

    const main = document.createElement('div');
    main.className = 's-rule-main';

    const title = document.createElement('div');
    title.className = 's-rule-title-line';
    const name = document.createElement('div');
    name.className = 's-rule-name';
    name.textContent = rule.name || 'Notification rule';
    const state = document.createElement('span');
    state.className = 's-rule-pill' + (rule.enabled ? '' : ' paused');
    state.textContent = rule.enabled ? 'Enabled' : 'Paused';
    const delivery = document.createElement('span');
    delivery.className = 's-rule-pill web';
    delivery.textContent = 'Web';
    title.append(name, state, delivery);
    if (_ntfyConfig?.enabled) {
      const ntfy = document.createElement('span');
      ntfy.className = 's-rule-pill ntfy';
      ntfy.textContent = 'ntfy';
      title.append(ntfy);
    }

    const meta = document.createElement('div');
    meta.className = 's-rule-meta';
    meta.textContent = `${sourceName(rule.source_id)} · ${zoneNameForRule(rule)} · ${classesText(rule.classes)} · ${cooldownText(rule.cooldown_seconds)}`;

    main.append(title, meta);

    const actions = document.createElement('div');
    actions.className = 's-rule-actions';
    const edit = document.createElement('button');
    edit.className = 's-btn';
    edit.type = 'button';
    edit.textContent = 'Edit';
    edit.addEventListener('click', () => openNotifyDrawer(rule));
    const toggle = document.createElement('button');
    toggle.className = 's-btn';
    toggle.type = 'button';
    toggle.textContent = rule.enabled ? 'Pause' : 'Enable';
    toggle.addEventListener('click', () => toggleNotifyRule(rule));
    const del = document.createElement('button');
    del.className = 's-btn s-btn-danger';
    del.type = 'button';
    del.textContent = 'Delete';
    del.addEventListener('click', () => deleteNotifyRule(rule));
    actions.append(edit, toggle, del);

    row.append(main, actions);
    list.appendChild(row);
  });
}

async function openNotifyDrawer(rule = null) {
  if (!_sources.length) return;
  _editingRuleId = rule?.id ?? null;
  document.getElementById('notificationDrawerTitle').textContent = rule ? 'Edit rule' : 'New rule';
  document.getElementById('notifyName').value = rule?.name || '';
  document.getElementById('notifyClasses').value = Array.isArray(rule?.classes) ? rule.classes.join(', ') : '';
  document.getElementById('notifyCooldown').value = rule?.cooldown_seconds ?? 60;
  document.getElementById('notifyEnabled').value = rule?.enabled === false ? '0' : '1';
  document.getElementById('notifyMsg').textContent = '';
  document.getElementById('notifyMsg').className = 's-save-msg';
  populateNotifySources(rule?.source_id);
  const sourceId = document.getElementById('notifySource').value;
  await populateNotifyZones(sourceId, rule?.zone_ref || 'whole_frame');
  notifyDrawer.hidden = false;
  showNotifyBtn.hidden = true;
}

function closeNotifyDrawer() {
  _editingRuleId = null;
  notifyDrawer.hidden = true;
  showNotifyBtn.hidden = false;
  document.getElementById('notifyMsg').textContent = '';
  document.getElementById('notifyMsg').className = 's-save-msg';
}

function collectNotifyRule() {
  const classes = document.getElementById('notifyClasses').value
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return {
    name: document.getElementById('notifyName').value.trim() || 'Notification rule',
    source_id: document.getElementById('notifySource').value,
    zone_ref: document.getElementById('notifyZone').value,
    classes,
    cooldown_seconds: parseInt(document.getElementById('notifyCooldown').value || '60', 10),
    enabled: document.getElementById('notifyEnabled').value === '1',
  };
}

async function saveNotifyRule() {
  const msg = document.getElementById('notifyMsg');
  const body = collectNotifyRule();
  if (!body.source_id) {
    msg.textContent = 'Select a camera';
    msg.className = 's-save-msg err';
    return;
  }
  msg.textContent = 'Saving…';
  msg.className = 's-save-msg';
  const url = _editingRuleId ? `/api/notifications/rules/${_editingRuleId}` : '/api/notifications/rules';
  const method = _editingRuleId ? 'PUT' : 'POST';
  const r = await fetch(url, {
    method,
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    msg.textContent = d.error || `Error ${r.status}`;
    msg.className = 's-save-msg err';
    return;
  }
  closeNotifyDrawer();
  await loadNotificationRules();
}

async function toggleNotifyRule(rule) {
  await fetch(`/api/notifications/rules/${rule.id}`, {
    method: 'PUT',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ enabled: !rule.enabled }),
  });
  await loadNotificationRules();
}

async function deleteNotifyRule(rule) {
  if (!confirm(`Delete ${rule.name || 'this rule'}?`)) return;
  await fetch(`/api/notifications/rules/${rule.id}`, { method: 'DELETE' });
  await loadNotificationRules();
}

showNotifyBtn.addEventListener('click', () => openNotifyDrawer());
cancelNotifyBtn.addEventListener('click', closeNotifyDrawer);
document.getElementById('saveNotifyBtn').addEventListener('click', saveNotifyRule);
document.getElementById('notifySource').addEventListener('change', e => {
  populateNotifyZones(e.target.value, 'whole_frame');
});

// ── Detection classes ────────────────────────────────
function detectionClassLabel(name) {
  return String(name || '').replaceAll('_', ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function selectedDetectionClasses() {
  return [...document.querySelectorAll('[data-detection-class]:checked')]
    .map(input => input.dataset.detectionClass)
    .filter(Boolean);
}

function updateDetectionSummary() {
  const selected = selectedDetectionClasses();
  const total = (_detectionConfig?.groups || [])
    .reduce((sum, group) => sum + (group.classes || []).length, 0);
  const summary = document.getElementById('detectionSummary');
  const save = document.getElementById('detectionSaveBtn');
  if (summary) {
    summary.textContent = selected.length
      ? `${selected.length} of ${total} model classes enabled`
      : 'Select at least one class';
  }
  if (save) save.disabled = selected.length === 0;
}

function setDetectionSelection(names) {
  const wanted = new Set(names || []);
  document.querySelectorAll('[data-detection-class]').forEach(input => {
    input.checked = wanted.has(input.dataset.detectionClass);
  });
  updateDetectionSummary();
}

function renderDetectionConfig() {
  const root = document.getElementById('detectionGroups');
  if (!root || !_detectionConfig) return;
  root.innerHTML = '';
  (_detectionConfig.groups || []).forEach(group => {
    const section = document.createElement('section');
    section.className = 's-detection-group';
    const title = document.createElement('h3');
    title.className = 's-detection-group-title';
    title.textContent = group.name;
    const options = document.createElement('div');
    options.className = 's-detection-options';
    (group.classes || []).forEach(item => {
      const label = document.createElement('label');
      label.className = 's-detection-option';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.detectionClass = item.name;
      input.checked = (_detectionConfig.enabled || []).includes(item.name);
      input.addEventListener('change', updateDetectionSummary);
      const text = document.createElement('span');
      text.textContent = detectionClassLabel(item.name);
      label.append(input, text);
      options.appendChild(label);
    });
    section.append(title, options);
    root.appendChild(section);
  });
  updateDetectionSummary();
}

async function loadDetectionConfig() {
  const root = document.getElementById('detectionGroups');
  const d = await fetch('/api/settings/detection-config', {cache:'no-store'})
    .then(async r => r.ok ? r.json() : Promise.reject(new Error(`Error ${r.status}`)))
    .catch(() => null);
  if (!d) {
    if (root) root.innerHTML = '<div class="s-rule-empty">Could not load detection classes.</div>';
    return;
  }
  _detectionConfig = d;
  renderDetectionConfig();
}

document.getElementById('detectionDefaultsBtn')?.addEventListener('click', () => {
  setDetectionSelection(_detectionConfig?.defaults || []);
});
document.getElementById('detectionAllBtn')?.addEventListener('click', () => {
  const all = (_detectionConfig?.groups || [])
    .flatMap(group => (group.classes || []).map(item => item.name));
  setDetectionSelection(all);
});
document.getElementById('detectionNoneBtn')?.addEventListener('click', () => {
  setDetectionSelection([]);
});
document.getElementById('detectionSaveBtn')?.addEventListener('click', async () => {
  const msg = document.getElementById('detectionMsg');
  const classes = selectedDetectionClasses();
  if (!classes.length) return;
  msg.textContent = 'Saving…';
  msg.className = 's-save-msg';
  const r = await fetch('/api/settings/detection-config', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({classes}),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    msg.textContent = d.error || `Error ${r.status}`;
    msg.className = 's-save-msg err';
    return;
  }
  _detectionConfig = d;
  renderDetectionConfig();
  msg.textContent = `Saved — ${d.enabled.length} classes active within a few seconds`;
  msg.className = 's-save-msg ok';
});

// ── Auto-cleanup / per-camera retention ───────────────
let _retention = null;
const RETENTION_DAY_CHOICES = [1, 2, 3, 7, 14, 30, 60, 90];

function retentionDaysLabel(days) {
  if (days == null) return 'forever';
  return days === 1 ? '1 day' : `${days} days`;
}

function updateRetentionPreview() {
  const globalRaw = document.getElementById('autoDays')?.value.trim();
  const globalDays = globalRaw ? parseFloat(globalRaw) : null;
  document.querySelectorAll('[data-retention-source]').forEach(select => {
    const sourceId = select.dataset.retentionSource;
    const globalOption = select.querySelector('option[value="global"]');
    if (globalOption) globalOption.textContent = `Use global (${retentionDaysLabel(globalDays)})`;
    const mode = document.querySelector(`[data-record-mode-source="${CSS.escape(sourceId)}"]`)?.value;
    const detail = document.querySelector(`[data-retention-detail="${CSS.escape(sourceId)}"]`);
    if (!detail) return;
    if (mode === 'live_only') {
      detail.textContent = 'Realtime page only — no recording, no detection';
      return;
    }
    const days = select.value === 'global' ? globalDays : parseFloat(select.value);
    detail.textContent = `Keeps footage ${days == null ? 'forever' : retentionDaysLabel(days)}`;
  });
}

function renderRetention() {
  const table = document.getElementById('retentionTable');
  if (!table || !_retention) return;
  const sources = _retention.sources || _sources || [];
  table.innerHTML = '';
  if (!sources.length) {
    table.innerHTML = '<tr><td colspan="3" class="s-quality-empty">No cameras configured.</td></tr>';
    return;
  }
  sources.forEach(source => {
    const sourceId = source.id;
    const row = document.createElement('tr');

    const camera = document.createElement('td');
    camera.dataset.label = 'Camera';
    const name = document.createElement('span');
    name.className = 's-quality-camera';
    name.textContent = source.name || sourceId;
    const id = document.createElement('span');
    id.className = 's-quality-camera-id';
    id.textContent = sourceId;
    camera.append(name, id);

    const modeTd = document.createElement('td');
    modeTd.dataset.label = 'Recording';
    const modeSel = document.createElement('select');
    modeSel.className = 's-quality-select';
    modeSel.dataset.recordModeSource = sourceId;
    [['continuous', 'Continuous'], ['live_only', 'Live only']].forEach(([v, label]) => {
      const opt = document.createElement('option');
      opt.value = v; opt.textContent = label;
      modeSel.appendChild(opt);
    });
    modeSel.value = _retention.record_modes?.[sourceId] || 'continuous';
    modeSel.addEventListener('change', updateRetentionPreview);
    modeTd.appendChild(modeSel);

    const ageTd = document.createElement('td');
    ageTd.dataset.label = 'Max age';
    const ageSel = document.createElement('select');
    ageSel.className = 's-quality-select';
    ageSel.dataset.retentionSource = sourceId;
    const globalOpt = document.createElement('option');
    globalOpt.value = 'global';
    ageSel.appendChild(globalOpt);
    const override = _retention.day_overrides?.[sourceId];
    const choices = [...RETENTION_DAY_CHOICES];
    if (override != null && !choices.includes(override)) choices.push(override);
    choices.sort((a, b) => a - b).forEach(days => {
      const opt = document.createElement('option');
      opt.value = String(days);
      opt.textContent = retentionDaysLabel(days);
      ageSel.appendChild(opt);
    });
    ageSel.value = override != null ? String(override) : 'global';
    ageSel.addEventListener('change', updateRetentionPreview);
    const detail = document.createElement('span');
    detail.className = 's-quality-detail';
    detail.dataset.retentionDetail = sourceId;
    ageTd.append(ageSel, detail);

    row.append(camera, modeTd, ageTd);
    table.appendChild(row);
  });
  updateRetentionPreview();
}

async function loadCleanupConfig() {
  const d = await fetch('/api/settings/cleanup-config').then(r=>r.json()).catch(()=>({}));
  _retention = d;
  const daysEl = document.getElementById('autoDays');
  const gbEl   = document.getElementById('autoGb');
  if (daysEl) { daysEl.value = d.cleanup_days ?? ''; daysEl.oninput = updateRetentionPreview; }
  if (gbEl)   gbEl.value   = d.cleanup_max_gb ?? '';
  renderRetention();
}

document.getElementById('autoSaveBtn').addEventListener('click', async () => {
  const days = document.getElementById('autoDays').value.trim();
  const gb   = document.getElementById('autoGb').value.trim();
  const msg  = document.getElementById('autoMsg');
  const dayOverrides = {};
  document.querySelectorAll('[data-retention-source]').forEach(select => {
    dayOverrides[select.dataset.retentionSource] =
      select.value === 'global' ? null : parseFloat(select.value);
  });
  const recordModes = {};
  document.querySelectorAll('[data-record-mode-source]').forEach(select => {
    recordModes[select.dataset.recordModeSource] = select.value;
  });
  msg.textContent = 'Saving…'; msg.className = 's-save-msg';
  const r = await fetch('/api/settings/cleanup-config', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      cleanup_days:   days ? parseFloat(days) : null,
      cleanup_max_gb: gb   ? parseFloat(gb)   : null,
      day_overrides:  dayOverrides,
      record_modes:   recordModes,
    })
  });
  const d = await r.json();
  if (r.ok) {
    _retention = d;
    renderRetention();
    msg.textContent = `Saved — ${d.cleanup_days ?? '∞'} days / ${d.cleanup_max_gb ?? '∞'} GB`;
    msg.className = 's-save-msg ok';
  } else {
    msg.textContent = d.error || `Error ${r.status}`;
    msg.className = 's-save-msg err';
  }
});

// ── Manual delete ─────────────────────────────────────
document.getElementById('cleanupBtn').addEventListener('click', async () => {
  const days = parseInt(document.getElementById('cleanupDays').value);
  const src  = document.getElementById('cleanupSource').value || undefined;
  const msg  = document.getElementById('cleanupMsg');
  const cameraLabel = src ? sourceName(src) : 'all cameras';
  if (!confirm(`Delete all footage older than ${days} days from ${cameraLabel}? This cannot be undone.`)) return;
  msg.textContent = 'Deleting…'; msg.className = 's-save-msg';
  const r = await fetch('/api/settings/cleanup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({days,source_id:src})});
  const d = await r.json();
  if (r.ok) {
    msg.textContent = `Deleted ${d.deleted_segments} clips and ${d.deleted_notifications || 0} notifications, freed ${fmt.bytes(d.freed_bytes)}`;
    msg.className = 's-save-msg ok';
    loadStatus();
  } else {
    msg.textContent = d.error || `Error ${r.status}`;
    msg.className = 's-save-msg err';
  }
});

// ── Sidebar scroll-spy ────────────────────────────────
const sideLinks = document.querySelectorAll('.s-side-link');
const sections  = ['system','cameras','detection','media-health','notifications','location','archive','storage'].map(id => document.getElementById(id)).filter(Boolean);

const settingsSection = document.getElementById('settingsSection');
for (const section of sections) {
  settingsSection.add(new Option(section.querySelector('.s-sec-title').textContent, section.id));
}
settingsSection.addEventListener('change', () => {
  const section = document.getElementById(settingsSection.value);
  if (!section) return;
  location.hash = section.id;
  section.scrollIntoView();
  settingsSection.value = '';
});

const observer = new IntersectionObserver(entries => {
  entries.forEach(entry => {
    if (entry.isIntersecting) {
      const id = entry.target.id;
      sideLinks.forEach(a => {
        a.classList.toggle('active', a.getAttribute('href') === '#'+id);
      });
    }
  });
}, { threshold: 0.2, rootMargin: '-48px 0px -60% 0px' });

sections.forEach(s => observer.observe(s));

// ── Init ──────────────────────────────────────────────
loadStatus();
Promise.all([loadCameras(), loadNtfyConfig()])
  .then(() => { loadNotificationRules(); loadStatus(); loadArchives(); });
document.getElementById('archiveRefreshBtn').addEventListener('click', loadArchives);
loadDetectionConfig();
loadMediaHealth();
loadCleanupConfig();
setInterval(loadMediaHealth, 30000);
setInterval(() => {
  if (!document.hidden && !document.getElementById('archiveCameras').contains(document.activeElement)) loadArchives();
}, 30000);

// Search the bundled gazetteer in this browser. Only Save writes a location.
(() => {
  const form = document.getElementById('locationForm');
  const save = form.querySelector('[type=submit]');
  const clear = document.getElementById('clearLocation');
  const message = document.getElementById('locationMsg');
  const name = document.getElementById('siteName');
  const lat = document.getElementById('siteLat');
  const lon = document.getElementById('siteLon');
  const list = document.getElementById('placeResults');
  const hint = document.getElementById('placeHint');
  const manual = document.getElementById('manualLocation');
  const fold = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
  let places, selected = -1, matches = [], revision = 0;

  function closeList() {
    revision++;
    list.hidden = true;
    selected = -1;
    name.removeAttribute('aria-activedescendant');
    name.setAttribute('aria-expanded', 'false');
    hint.textContent = '';
  }
  function choose(index) {
    const [town, area, latitude, longitude] = matches[index];
    name.value = [town, area].join(', ').slice(0, 80);
    lat.value = latitude;
    lon.value = longitude;
    closeList();
    save.disabled = false;
    name.focus();
  }
  async function search() {
    closeList();
    const current = revision;
    message.textContent = '';
    lat.value = lon.value = '';
    save.disabled = true;
    const query = fold(name.value);
    if (!query) return;
    try {
      if (!places) {
        hint.textContent = 'Loading towns and cities…';
        places = fetch('/api/settings/places').then(r => {
          if (!r.ok) throw new Error();
          return r.json();
        }).then(rows => rows.map(row => ({row, key:fold(row[0]), alias:fold(row[4])})));
      }
      const index = await places;
      if (revision !== current) return;
      // Population order breaks ties, with exact city matches ahead of prefixes.
      const exact = [], prefix = [];
      for (const {row, key, alias} of index) {
        if (key === query || alias === query) exact.push(row);
        else if (prefix.length < 8 && (key.startsWith(query) || alias.startsWith(query))) prefix.push(row);
      }
      matches = exact.concat(prefix).slice(0, 8);
      hint.textContent = matches.length ? '' : 'No match. Try a nearby town or enter coordinates below.';
      list.replaceChildren(...matches.map(([town, area], i) => {
        const option = document.createElement('div');
        option.id = 'place-' + i;
        option.setAttribute('role', 'option');
        option.textContent = town + ', ' + area;
        option.addEventListener('mousedown', e => e.preventDefault());
        option.addEventListener('click', () => choose(i));
        return option;
      }));
      list.hidden = !matches.length;
      name.setAttribute('aria-expanded', String(!list.hidden));
    } catch {
      places = null;
      if (revision === current) hint.textContent = 'Search unavailable. Try again or enter coordinates below.';
    }
  }
  name.addEventListener('input', search);
  name.addEventListener('keydown', event => {
    if (list.hidden) return;
    if (event.key === 'Escape') { event.preventDefault(); closeList(); return; }
    if (event.key === 'Enter') {
      event.preventDefault();
      choose(Math.max(selected, 0));
      return;
    }
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const down = event.key === 'ArrowDown';
    selected = selected < 0 ? (down ? 0 : matches.length - 1)
      : (selected + (down ? 1 : -1) + matches.length) % matches.length;
    Array.from(list.children).forEach((option, i) => option.setAttribute('aria-selected', String(i === selected)));
    name.setAttribute('aria-activedescendant', list.children[selected].id);
    list.children[selected].scrollIntoView({block:'nearest'});
  });
  document.addEventListener('pointerdown', e => {
    if (e.target !== name && !list.contains(e.target)) closeList();
  });
  name.addEventListener('keydown', e => { if (e.key === 'Tab') closeList(); });
  manual.addEventListener('input', () => {
    closeList();
    message.textContent = '';
    save.disabled = !lat.value || !lon.value;
  });
  async function sync(value) {
    const loading = value === undefined;
    closeList();
    save.disabled = clear.disabled = name.disabled = lat.disabled = lon.disabled = true;
    message.textContent = loading ? 'Loading…' : 'Saving…';
    try {
      const response = await fetch('/api/settings/location', loading ? {} : {
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(value)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Location unavailable.');
      name.value = data.location?.name ?? '';
      lat.value = data.location?.latitude ?? '';
      lon.value = data.location?.longitude ?? '';
      clear.hidden = !data.location;
      message.textContent = loading ? '' : data.location ? 'Location saved' : 'Location cleared';
      message.className = 's-save-msg ok';
    } catch (err) {
      message.textContent = err.message;
      message.className = 's-save-msg err';
    } finally {
      clear.disabled = name.disabled = lat.disabled = lon.disabled = false;
      save.disabled = !lat.value || !lon.value;
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (save.disabled) return;
    sync({name:name.value.trim(), latitude:lat.valueAsNumber, longitude:lon.valueAsNumber});
  });
  clear.addEventListener('click', () => sync(null));
  sync();
})();

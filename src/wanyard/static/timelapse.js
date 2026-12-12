(() => {
  const $ = id => document.getElementById(id);
  const cameraSelect = $('camera');
  const startInput = $('range-start');
  const endInput = $('range-end');
  const notice = $('notice');
  const stage = $('photo-stage');
  const preview = $('frame-preview');
  const stageEmpty = $('stage-empty');
  const filmstrip = $('filmstrip');
  const timeline = $('timeline-window');
  const timelineEmpty = $('timeline-empty');
  const frameTime = $('frame-time');
  const countLabel = $('frame-count');
  const recordingStatus = $('recording-status');
  const originalLink = $('original-link');
  const scrubLabel = $('scrub-label');
  const daylightToggle = $('daylight-only');
  const DAY = 86400;
  let cameras = [];
  let currentCamera = null;
  let allFrames = [];
  let frames = [];
  let recordings = [];
  let selection = null;
  const query = new URLSearchParams(location.search);
  daylightToggle.checked = query.get('daylight') === '1';
  let daylightIntervals = [];
  let selectedIndex = -1;
  let previewIndex = -1;
  let left = 0, span = 0;
  let playing = false;
  let playTimer = null;
  let drag = null;
  let frameRequest = 0;

  const localValue = epoch => {
    const date = new Date(epoch * 1000);
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };
  const epochValue = value => Math.floor(new Date(value).getTime() / 1000);
  const formatDate = epoch => new Intl.DateTimeFormat(undefined, {
    weekday:'short', year:'numeric', month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false
  }).format(new Date(epoch * 1000));
  const tickLabel = new Intl.DateTimeFormat(undefined, {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
  const api = (camera, epoch) => `/api/archive/${encodeURIComponent(camera)}/${encodeURIComponent(epoch)}/full`;

  async function responseJson(response) {
    let data;
    try { data = await response.json(); } catch { throw new Error(`The archive returned an unreadable response (${response.status}).`); }
    if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : `Archive request failed (${response.status}).`);
    return data;
  }
  function setNotice(message = '', error = false) {
    notice.textContent = message;
    notice.classList.toggle('error', error);
  }
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const stamp = i => tickLabel.format(new Date(frames[i] * 1000));
  const cursor = $('cursor');
  const cache = new Map();
  let generation = 0;
  let pendingHover = null;

  function preload(url, priority) {
    let entry = cache.get(url);
    if (entry) cache.delete(url);
    else {
      const image = new Image();
      image.fetchPriority = priority;
      image.src = url;
      entry = {image, ready: image.decode().then(() => image, () => {
        if (cache.get(url) === entry) cache.delete(url);
        return null;
      })};
    }
    cache.set(url, entry);
    if (cache.size > 9) cache.delete(cache.keys().next().value);
    return entry;
  }

  function cancelHover() {
    if (!pendingHover) return;
    const {url, entry} = pendingHover;
    pendingHover = null;
    if (entry.image.complete) return;
    if (cache.get(url) === entry) cache.delete(url);
    entry.image.removeAttribute('src');
  }

  async function display(i, transient = false) {
    if (!frames.length) return;
    previewIndex = i;
    const token = ++generation;
    const epoch = frames[i];
    const url = api(currentCamera.id, epoch);
    if (pendingHover?.url !== url) cancelHover();
    const entry = preload(url, 'high');
    pendingHover = transient ? {url, entry} : null;
    cursor.style.left = (100 * (i-left+.5) / span) + '%';
    cursor.hidden = i < left || i >= left+span;
    scrubLabel.textContent = transient ? stamp(i) : '';
    if (playing) {
      for (let j = 1; j <= 5 && i+j < frames.length; j++) {
        preload(api(currentCamera.id, frames[i+j]), 'low');
      }
    }
    const image = await entry.ready;
    if (token !== generation) return;
    pendingHover = null;
    if (!image) {
      if (playing) stop();
      setNotice('Frame unavailable. Refresh the range to check retention.', true);
      return;
    }
    if (preview.src !== image.src) preview.src = image.src;
    stageEmpty.classList.add('hidden');
    const covered = recordings.some(([lo, hi]) => lo <= epoch && epoch < hi);
    originalLink.classList.toggle('hidden', !covered);
    originalLink.href = '/?source=' + encodeURIComponent(currentCamera.id) + '&ts=' + epoch;
    recordingStatus.textContent = covered ? 'Recording available' : 'Archived still only';
    frameTime.textContent = formatDate(epoch);
    frameTime.dateTime = new Date(epoch * 1000).toISOString();
    countLabel.innerHTML = (i+1).toLocaleString() + ' <span>/ ' + frames.length.toLocaleString() + '</span>';
    timeline.setAttribute('aria-valuenow', i+1);
    timeline.setAttribute('aria-valuetext', frameTime.textContent);
    if (playing) advance();
  }

  // The strip always fits the viewport. Only its representative thumbnails
  // are fetched, while every frame remains reachable by pointer or keyboard.
  function drawStrip() {
    filmstrip.replaceChildren();
    cursor.hidden = !span;
    if (!span) return;
    const n = Math.min(span, Math.max(3, Math.floor(timeline.clientWidth / 96)));
    for (let j = 0; j < n; j++) {
      const index = left + Math.floor((j+.5)*span/n);
      const tile = document.createElement('div');
      tile.className = 'frame-tile';
      const image = new Image();
      image.alt = '';
      image.draggable = false;
      image.fetchPriority = 'low';
      image.decoding = 'async';
      image.src = api(currentCamera.id, frames[index]);
      tile.dataset.time = stamp(index);
      tile.append(image);
      filmstrip.append(tile);
    }
    $('timeline-start').textContent = stamp(left);
    $('timeline-end').textContent = stamp(left+span-1);
    $('zoom-value').textContent = Number((frames.length / span).toFixed(1)) + '×';
    cursor.style.left = 100*(previewIndex-left+.5)/span+'%';
    cursor.hidden = previewIndex < left || previewIndex >= left + span;
  }
  new ResizeObserver(drawStrip).observe(timeline);

  function zoom(factor, fraction = .5) {
    if (!frames.length) return;
    const next = clamp(Math.round(span * factor), Math.min(3, frames.length), frames.length);
    left = clamp(Math.round(left + fraction*(span-next)), 0, frames.length-next);
    span = next;
    drawStrip();
  }
  $('zoom-in').onclick = () => zoom(.5);
  $('zoom-out').onclick = () => zoom(2);
  $('zoom-value').onclick = () => zoom(Infinity);

  function select(i) {
    if (!frames.length) return;
    selectedIndex = clamp(i, 0, frames.length-1);
    if (selectedIndex < left || selectedIndex >= left+span) {
      left = clamp(selectedIndex - Math.floor(span/2), 0, frames.length-span);
      drawStrip();
    }
    display(selectedIndex);
  }
  function stop() {
    clearTimeout(playTimer);
    playing = false;
    $('play').textContent = '▶';
    $('play').setAttribute('aria-label','Play frames');
  }
  // Use the shortest visible cadence as one tick. Skip nights and long outages.
  let tick = 1;
  const minutes = i => Math.max(1, Math.round((frames[i+1]-frames[i])/60));
  function advance() {
    clearTimeout(playTimer);
    const gap = minutes(selectedIndex);
    const ticks = gap <= 60 ? gap / tick : 1;
    playTimer = setTimeout(() => {
      if (!playing) return;
      if (selectedIndex >= frames.length-1) {
        stop();
        display(selectedIndex);
        return;
      }
      select(selectedIndex+1);
    }, 100 * ticks / Number($('play-speed').value));
  }
  function toggle() {
    if (!frames.length) return;
    if (playing) { stop(); display(selectedIndex); return; }
    playing = true;
    select(selectedIndex === frames.length-1 ? 0 : selectedIndex);
    $('play').textContent = 'Ⅱ';
    $('play').setAttribute('aria-label','Pause frames');
  }

  function render() {
    stop();
    const prior = frames[selectedIndex];
    let windowIndex = 0;
    frames = !daylightToggle.checked ? allFrames : allFrames.filter(epoch => {
      while (daylightIntervals[windowIndex]?.[1] <= epoch) windowIndex++;
      return daylightIntervals[windowIndex]?.[0] <= epoch;
    });
    left = 0;
    span = frames.length;
    tick = 60;
    for (let i=0; i+1<span; i++) tick = Math.min(tick, minutes(i));
    timeline.setAttribute('aria-valuemax', Math.max(1, span));
    const recorded = selection && recordings.some(([a,b]) => a < selection.end && b > selection.start);
    $('export').disabled = !selection || (!recorded && !span);
    for (const id of ['play','step-back','step-forward','zoom-in','zoom-out','zoom-value']) $(id).disabled = !span;
    timelineEmpty.classList.toggle('hidden', !!span);
    $('export-error').textContent = '';
    drawStrip();
    if (span) {
      const index = frames.indexOf(prior);
      select(index < 0 ? 0 : index);
      $('timeline-summary').textContent = span.toLocaleString() + ' frames · ' + stamp(0) + ' – ' + stamp(span-1);
      setNotice('');
    } else {
      generation++;
      cancelHover();
      selectedIndex = previewIndex = -1;
      preview.removeAttribute('src');
      stageEmpty.classList.remove('hidden');
      originalLink.classList.add('hidden');
      for (const id of ['frame-count','frame-time','recording-status','timeline-start','timeline-end','timeline-summary','scrub-label']) $(id).textContent = '';
      stageEmpty.lastElementChild.textContent = recorded ? 'Recordings available for export' : 'No frames in this range';
      setNotice(recorded ? 'Choose Export MP4 to create a timelapse from recordings.' :
        currentCamera.enabled ? 'No frames in this range.' : 'Enable still capture in Archive settings for instant playback.');
    }
  }

  async function loadFrames(range) {
    stop();
    selection = null;
    const seq = ++frameRequest;
    const camera = currentCamera;
    const params = new URLSearchParams(range || {});
    setNotice('Loading frames…');
    $('export').disabled = true;
    try {
      const data = await responseJson(await fetch('/api/archive/' + encodeURIComponent(camera.id) + '/frames?' + params));
      if (seq !== frameRequest) return;
      allFrames = data.frames;
      recordings = data.recordings;
      daylightIntervals = data.daylight;
      daylightToggle.closest('.daylight-control').classList.toggle('hidden', !data.hasLocation);
      if (!data.hasLocation) daylightToggle.checked = false;
      if (!range) {
        const start = Math.min(allFrames[0] ?? Infinity, recordings[0]?.[0] ?? Infinity);
        if (Number.isFinite(start)) {
          startInput.value = localValue(start);
          selection = {start, end: Date.now()/1000};
        }
      } else selection = range;
      render();
    } catch (error) {
      if (seq !== frameRequest) return;
      allFrames = []; render(); setNotice(error.message, true);
    }
  }
  function preset(name) {
    document.querySelectorAll('[data-range]').forEach(button => button.classList.toggle('active', button.dataset.range === name));
    const more = $('more-ranges');
    more.value = [...more.options].some(o => o.value === name) ? name : '';
    more.classList.toggle('active', !!more.value);
    const url = new URL(location.href);
    if (name) url.searchParams.set('preset',name);
    else url.searchParams.delete('preset');
    url.searchParams.set('camera',currentCamera.id);
    history.replaceState(null,'',url);
    if (!name) return;
    let end = Date.now()/1000;
    let start = name === 'all' ? currentCamera.oldest || end : end - (name === 'week' ? 7 : 1)*DAY;
    if (name === 'last-hour') start = end - 3600;
    if (['today','yesterday','three-days'].includes(name)) {
      const midnight = new Date();
      midnight.setHours(0,0,0,0);
      if (name !== 'today') {
        end = midnight.getTime()/1000;
        midnight.setDate(midnight.getDate() - (name === 'three-days' ? 3 : 1));
      }
      start = midnight.getTime()/1000;
    }
    startInput.value = localValue(start);
    endInput.value = localValue(end);
    loadFrames(name === 'all' ? null : {start,end});
  }
  function chooseCamera() {
    const customRange = currentCamera && !new URLSearchParams(location.search).has('preset') && selection;
    currentCamera = cameras.find(c => c.id === cameraSelect.value);
    selection = null;
    frames = allFrames = recordings = [];
    render();
    if (customRange) {
      preset(null);
      loadFrames(customRange);
      return;
    }
    const name = new URLSearchParams(location.search).get('preset');
    preset(['day','week','today','yesterday','last-hour','three-days'].includes(name) ? name : 'all');
  }
  $('more-ranges').onchange = event => preset(event.target.value || 'all');
  async function init() {
    try {
      cameras = (await responseJson(await fetch('/api/archive'))).cameras;
      if (!cameras.length) throw new Error('No recording cameras available.');
      cameraSelect.replaceChildren(...cameras.map(c => new Option(c.id, c.id)));
      const id = new URLSearchParams(location.search).get('camera');
      cameraSelect.value = (cameras.find(c => c.id === id) || cameras.find(c => c.enabled) || cameras[0]).id;
      cameraSelect.disabled = false;
      chooseCamera();
    } catch (error) {
      cameraSelect.replaceChildren(new Option('Unavailable', ''));
      setNotice(error.message, true);
    }
  }
  cameraSelect.onchange = chooseCamera;
  document.querySelectorAll('[data-range]').forEach(button => button.onclick = () => preset(button.dataset.range));
  for (const input of [startInput,endInput]) input.onchange = () => {
    preset(null);
    const start = epochValue(startInput.value), end = epochValue(endInput.value)+59.999;
    if (end >= start) loadFrames({start,end});
    else { ++frameRequest; selection = null; setNotice('Choose a valid start and end time.', true); $('export').disabled = true; }
  };
  daylightToggle.onchange = () => {
    const url = new URL(location.href);
    if (daylightToggle.checked) url.searchParams.set('daylight','1');
    else url.searchParams.delete('daylight');
    history.replaceState(null,'',url);
    render();
  };

  function fraction(event) {
    const box = timeline.getBoundingClientRect();
    return clamp((event.clientX-box.left) / box.width, 0, 1);
  }
  const at = event => left + Math.min(span-1, Math.floor(fraction(event)*span));
  timeline.onpointerdown = event => {
    if (!span || event.button !== 0) return;
    stop();
    drag = event.pointerId;
    timeline.setPointerCapture(drag);
    display(at(event), true);
  };
  timeline.onpointermove = event => {
    if (playing || !span || (drag === null && event.pointerType === 'touch')) return;
    const i = at(event);
    if (i !== previewIndex) display(i, true);
  };
  timeline.onpointerup = event => {
    if (event.pointerId !== drag) return;
    drag = null;
    select(at(event));
  };
  timeline.onpointercancel = () => { drag = null; display(selectedIndex); };
  timeline.onpointerleave = () => { if (drag === null && !playing) display(selectedIndex); };
  timeline.addEventListener('wheel', event => {
    if (event.ctrlKey || !span) return;
    event.preventDefault();
    zoom(event.deltaY < 0 ? .75 : 1.4, fraction(event));
    if (!playing) display(at(event), true);
  }, {passive:false});
  $('play').onclick = toggle;
  $('play-speed').onchange = () => {
    if (playing) { clearTimeout(playTimer); display(selectedIndex); }
  };
  $('step-back').onclick = () => { stop(); select(selectedIndex-1); };
  $('step-forward').onclick = () => { stop(); select(selectedIndex+1); };
  $('fullscreen').onclick = () => document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen?.();
  stage.ondblclick = event => {
    if (!event.target.closest('a,button') && !originalLink.classList.contains('hidden')) originalLink.click();
  };
  document.addEventListener('keydown', event => {
    if (dialog.open) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(event.target.tagName) || event.isComposing || !span) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); $('step-back').click(); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); $('step-forward').click(); }
    else if (event.code === 'Space') { event.preventDefault(); toggle(); }
    else if (event.key === 'f') $('fullscreen').click();
  });
  const dialog = $('export-dialog'), video = $('result');
  const duration = $('duration'), height = $('height');
  let job = null, stream = null, downloadURL = null, sourceTimes = [];

  function clearResult() {
    stream?.destroy();
    stream = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.hidden = true;
    if (downloadURL) URL.revokeObjectURL(downloadURL);
    downloadURL = null;
    sourceTimes = [];
    $('result-time').textContent = $('export-error').textContent = $('job-state').textContent = '';
    $('result-jump').hidden = $('download').hidden = true;
    $('download').removeAttribute('href');
  }
  function options() {
    clearResult();
    const custom = Number(duration.value) > 0;
    height.options[0].disabled = custom;
    height.value = custom ? '1080' : '0';
    height.disabled = !custom;
    $('create').hidden = false;
    $('export-help').textContent = custom
      ? 'Samples completed recordings at finer intervals and uses saved frames where video has expired. Missing footage may shorten the film.'
      : 'Uses saved frames at 24 fps. Pick a duration to include finer detail from recordings and choose a resolution.';
  }
  duration.onchange = options;
  height.onchange = () => { clearResult(); $('create').hidden = false; };
  $('export').onclick = () => {
    if (!selection) return;
    stop();
    let ticks = 1;
    for (let i=0; i+1<span; i++) {
      const gap = minutes(i);
      ticks += gap <= 60 ? gap / tick : 1;
    }
    const seconds = Math.min(2400, Math.round(ticks)) / 24;
    duration.options[0].textContent = span ? 'Auto · ' + (seconds < .1 ? '<0.1' : seconds.toFixed(1)) + ' s' : 'Auto';
    duration.options[0].disabled = !span;
    duration.value = span ? '0' : '20';
    const date = new Intl.DateTimeFormat(undefined, {year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
    $('export-range').textContent = currentCamera.id + ' · ' + date.formatRange(new Date(selection.start*1000), new Date(selection.end*1000))
      + (daylightToggle.checked ? ' · Daylight only' : '');
    options();
    dialog.showModal();
  };
  function busy(active) {
    $('progress').hidden = $('cancel-export').hidden = !active;
    $('create').hidden = active || !$('download').hidden;
    duration.disabled = active;
    height.disabled = active || !Number(duration.value);
  }
  function cancelExport() {
    if (!job) return;
    const task = job;
    job = null;
    task.controller.abort();
    if (task.url) fetch(task.url, {method:'DELETE'}).catch(()=>{});
    clearResult();
    busy(false);
    $('job-state').textContent = 'Export cancelled.';
  }
  $('cancel-export').onclick = cancelExport;
  $('dismiss').onclick = () => dialog.close();
  dialog.onclose = () => { cancelExport(); clearResult(); };
  function updateResultTime() {
    const ts = sourceTimes[Math.floor(video.currentTime*30)];
    $('result-time').textContent = ts ? formatDate(ts) : '';
    const link = $('result-jump');
    link.hidden = !video.paused || !ts || !recordings.some(([a,b]) => a <= ts && ts < b);
    if (!link.hidden) link.href = '/?source=' + encodeURIComponent(currentCamera.id) + '&ts=' + ts;
  }
  for (const name of ['timeupdate','pause','play','seeked']) video.addEventListener(name,updateResultTime);
  function previewJob(url) {
    const src = url + '/preview/preview.m3u8';
    if (window.Hls?.isSupported()) {
      stream = new Hls({startPosition:0, lowLatencyMode:false, liveSyncDurationCount:90});
      stream.loadSource(src);
      stream.attachMedia(video);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) video.src = src;
    else return;
    video.hidden = false;
    video.play().catch(()=>{});
  }
  async function renderJob(task, camera, signal) {
    const payload = {camera, start:Math.floor(selection.start), end:Math.ceil(selection.end),
      daylight:daylightToggle.checked, duration:Number(duration.value), height:Number(height.value), include_stills:true};
    const data = await responseJson(await fetch('/api/timelapse/jobs', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)
    }));
    task.url = '/api/timelapse/jobs/' + encodeURIComponent(data.id);
    if (signal.aborted) {
      await fetch(task.url, {method:'DELETE'});
      return;
    }
    while (!signal.aborted) {
      const status = await responseJson(await fetch(task.url,{signal}));
      if (signal.aborted) return;
      if (status.times) sourceTimes = status.times;
      if (status.state === 'done') {
        $('job-state').textContent = status.missing ? 'Ready · ' + status.missing + ' missing samples skipped.' : 'Ready to download';
        return task.url + '/film.mp4';
      }
      if (status.state !== 'running') throw new Error(status.error || 'Export cancelled.');
      if (status.preview && video.hidden) previewJob(task.url);
      $('progress').value = status.progress;
      $('job-state').textContent = 'Rendering · ' + status.progress + '%';
      await new Promise(resolve => setTimeout(resolve,700));
    }
  }
  $('create').onclick = async () => {
    if (job || !selection) return;
    const task = job = {controller:new AbortController()};
    const signal = task.controller.signal;
    const camera = currentCamera.id;
    clearResult();
    busy(true);
    $('progress').removeAttribute('value');
    $('job-state').textContent = 'Preparing MP4…';
    try {
      let url;
      if (Number(duration.value)) {
        url = await renderJob(task, camera, signal);
      } else {
        const params = new URLSearchParams({start:frames[0],end:frames.at(-1),daylight:daylightToggle.checked ? 1 : 0,fps:24});
        const response = await fetch('/api/archive/' + encodeURIComponent(camera) + '/export?' + params,{signal});
        if (!response.ok) await responseJson(response);
        const blob = await response.blob();
        if (signal.aborted) return;
        url = downloadURL = URL.createObjectURL(blob);
        $('job-state').textContent = 'Ready to download';
      }
      if (signal.aborted) return;
      const position = video.currentTime, paused = !video.hidden && video.paused;
      stream?.destroy();
      stream = null;
      video.hidden = false;
      video.src = url;
      if (position) video.currentTime = position;
      if (!paused) video.play().catch(()=>{});
      $('download').href = url;
      $('download').download = 'wanyard-' + camera + '.mp4';
      $('download').hidden = false;
    } catch (error) {
      if (!signal.aborted) { clearResult(); $('export-error').textContent = error.message; }
    } finally {
      if (job === task) { job = null; busy(false); }
    }
  };
  window.addEventListener('pagehide', stop);
  init();
})();

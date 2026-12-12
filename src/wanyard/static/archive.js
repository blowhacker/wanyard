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
  const api = (camera, epoch, kind) => `/api/archive/${encodeURIComponent(camera)}/${encodeURIComponent(epoch)}/${kind}`;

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
  let fullTimer, generation = 0;
  const caches = {preview: new Map(), full: new Map()};
  const HOVER_DELAY_MS = 5;

  // Share pending decodes across hover, selection and playback. Limit the
  // full-size working set independently from lightweight scrub previews.
  function preload(i, kind) {
    const url = api(currentCamera.id, frames[i], kind);
    const cache = caches[kind];
    let ready = cache.get(url);
    if (ready) cache.delete(url);
    else {
      const image = new Image();
      image.src = url;
      ready = image.decode().then(() => image, () => {
        if (cache.get(url) === ready) cache.delete(url);
        return null;
      });
    }
    cache.set(url, ready);
    if (cache.size > (kind === 'full' ? 9 : 20)) cache.delete(cache.keys().next().value);
    return ready;
  }

  function display(i, transient = false) {
    if (!frames.length) return;
    previewIndex = i;
    clearTimeout(fullTimer);
    const token = ++generation;
    const epoch = frames[i];
    let sharp = false;
    const show = image => {
      if (token !== generation || !image) return;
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
    };
    const full = async () => {
      if (token !== generation) return;
      const image = await preload(i, 'full');
      if (token !== generation) return;
      if (!image) {
        if (playing) stop();
        setNotice('Full-resolution frame unavailable. Refresh the range to check retention.', true);
        return;
      }
      sharp = true;
      show(image);
      if (playing) advance();
    };
    if (transient) {
      // Start the timer immediately, even when the JPEG is still in flight.
      preload(i, 'preview').then(image => { if (!sharp) show(image); });
      fullTimer = setTimeout(full, HOVER_DELAY_MS);
    } else {
      full();
      if (playing) {
        for (let j = 1; j <= 5 && i+j < frames.length; j++) preload(i+j, 'full');
      }
    }
    cursor.style.left = (100 * (i-left+.5) / span) + '%';
    cursor.hidden = i < left || i >= left+span;
    scrubLabel.textContent = transient ? stamp(i) : '';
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
      image.src = api(currentCamera.id, frames[index], 'thumb');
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
    const ticks = $('pace').value === 'time' && gap <= 60 ? gap / tick : 1;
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
    for (const id of ['play','step-back','step-forward','export','zoom-in','zoom-out','zoom-value']) $(id).disabled = !span;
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
      selectedIndex = previewIndex = -1;
      preview.removeAttribute('src');
      stageEmpty.classList.remove('hidden');
      originalLink.classList.add('hidden');
      for (const id of ['frame-count','frame-time','recording-status','timeline-start','timeline-end','timeline-summary','scrub-label']) $(id).textContent = '';
      setNotice(currentCamera.enabled ? 'No frames in this range.' : 'Archiving is off for this camera. Enable it in Archive settings.');
    }
  }

  async function loadFrames(range) {
    stop();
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
      if (!range && allFrames.length) {
        startInput.value = localValue(allFrames[0]);
        endInput.value = localValue(allFrames.at(-1));
      }
      render();
    } catch (error) {
      if (seq !== frameRequest) return;
      allFrames = []; render(); setNotice(error.message, true);
    }
  }
  function preset(name) {
    document.querySelectorAll('[data-range]').forEach(button => button.classList.toggle('active', button.dataset.range === name));
    if (!name) return;
    const end = currentCamera.newest || Date.now()/1000;
    const start = name === 'all' ? currentCamera.oldest || end : end - (name === 'week' ? 7 : 1)*DAY;
    startInput.value = localValue(start);
    endInput.value = localValue(end);
    loadFrames(name === 'all' ? null : {start,end});
  }
  function chooseCamera() {
    currentCamera = cameras.find(c => c.id === cameraSelect.value);
    document.querySelector('.back-link').href = '/timelapse?camera=' + encodeURIComponent(currentCamera.id);
    history.replaceState(null, '', '/archive?camera=' + encodeURIComponent(currentCamera.id));
    frames = allFrames = [];
    render();
    preset('all');
  }
  async function init() {
    try {
      cameras = (await responseJson(await fetch('/api/archive'))).cameras;
      if (!cameras.length) throw new Error('No recording cameras available.');
      cameraSelect.replaceChildren(...cameras.map(c => new Option(c.id + (c.enabled ? '' : ' · off'), c.id)));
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
    else { setNotice('Choose a valid start and end time.', true); $('export').disabled = true; }
  };
  daylightToggle.onchange = render;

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
  for (const input of [$('pace'), $('play-speed')]) input.onchange = () => {
    if (playing) { clearTimeout(playTimer); display(selectedIndex); }
  };
  $('step-back').onclick = () => { stop(); select(selectedIndex-1); };
  $('step-forward').onclick = () => { stop(); select(selectedIndex+1); };
  $('fullscreen').onclick = () => document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen?.();
  stage.ondblclick = event => {
    if (!event.target.closest('a,button') && !originalLink.classList.contains('hidden')) originalLink.click();
  };
  document.addEventListener('keydown', event => {
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(event.target.tagName) || event.isComposing || !span) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); $('step-back').click(); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); $('step-forward').click(); }
    else if (event.code === 'Space') { event.preventDefault(); toggle(); }
    else if (event.key === 'f') $('fullscreen').click();
  });
  $('export').onclick = async () => {
    if (!span) return;
    const button = $('export');
    const params = new URLSearchParams({start:frames[0], end:frames.at(-1), daylight:daylightToggle.checked ? 1 : 0, fps:24, pace:$('pace').value});
    button.disabled = true;
    button.textContent = 'Preparing MP4…';
    $('export-error').textContent = '';
    const camera = currentCamera.id;
    try {
      const response = await fetch('/api/archive/' + encodeURIComponent(camera) + '/export?' + params);
      if (!response.ok) await responseJson(response);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await response.blob());
      link.download = 'wanyard-' + camera + '.mp4';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    } catch (error) { $('export-error').textContent = error.message; }
    finally { button.disabled = !span; button.textContent = 'Export MP4 ↓'; }
  };
  window.addEventListener('pagehide', stop);
  init();
})();

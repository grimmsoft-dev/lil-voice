// LilVoice window: the call itself (WebRTC), meters, devices, and feeding OBS.
const $ = (id) => document.getElementById(id);
const saved = (key, fallback) => {
  try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
};
const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));

let info = { name: 'someone', port: 0, code: '' };
let state = 'idle'; // idle | searching | calling | ringing | connecting | incall
let peerName = '';
let mic = null; // our microphone stream
let muted = false;
let pc = null; // the call
let es = null; // caller side: event stream from the person we called
let callOrigin = null;
let callId = null;
let peerId = null; // callee side: id of the caller's stream on our server
let remoteTrack = null;
const obs = new Map(); // id -> { pc, who, sender } pages OBS has open
const remoteAudio = $('remote');

const micTrack = () => (mic ? mic.getAudioTracks()[0] || null : null);

// ---------- sound quality ----------

// Ask for full-band, high-bitrate voice instead of phone-call quality.
function hq(sdp) {
  return sdp.replace(/a=fmtp:(\d+) ([^\r\n]*useinbandfec=1[^\r\n]*)/g, (line, pt, rest) =>
    /maxaveragebitrate/.test(rest) ? line : `a=fmtp:${pt} ${rest};maxaveragebitrate=256000;maxplaybackrate=48000;stereo=0;usedtx=0;cbr=1`
  );
}

async function tune(conn) {
  for (const sender of conn.getSenders()) {
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) continue;
      params.encodings[0].maxBitrate = 256000;
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      await sender.setParameters(params);
    } catch {}
  }
}

function iceDone(conn) {
  return new Promise((resolve) => {
    if (conn.iceGatheringState === 'complete') return resolve();
    const t = setTimeout(resolve, 1500);
    conn.addEventListener('icegatheringstatechange', () => {
      if (conn.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
    });
  });
}

// ---------- level meters ----------

const audioCtx = new AudioContext({ latencyHint: 'interactive' });
function makeMeter(bar) {
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 1024;
  const data = new Float32Array(analyser.fftSize);
  let source = null;
  let shown = 0;
  return {
    attach(stream) {
      if (source) { try { source.disconnect(); } catch {} source = null; }
      if (stream && stream.getAudioTracks().length) {
        source = audioCtx.createMediaStreamSource(stream);
        source.connect(analyser);
      }
    },
    draw() {
      let peak = 0;
      if (source) {
        analyser.getFloatTimeDomainData(data);
        for (let i = 0; i < data.length; i++) { const a = Math.abs(data[i]); if (a > peak) peak = a; }
      }
      // -60 dB .. 0 dB across the bar, falling back smoothly.
      const level = peak > 0 ? Math.max(0, Math.min(1, (20 * Math.log10(peak) + 60) / 60)) : 0;
      shown = level > shown ? level : shown * 0.9;
      bar.style.width = (shown * 100).toFixed(1) + '%';
    },
  };
}
const meterMe = makeMeter($('meterMe'));
const meterThem = makeMeter($('meterThem'));
(function loop() { meterMe.draw(); meterThem.draw(); requestAnimationFrame(loop); })();

// ---------- microphone + devices ----------

async function openMic() {
  const studio = $('studio').checked;
  const id = $('micSel').value;
  const want = (deviceId) => ({
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      echoCancellation: !studio,
      noiseSuppression: !studio,
      autoGainControl: !studio,
      channelCount: 1,
      sampleRate: 48000,
    },
  });
  let stream = null;
  try { stream = await navigator.mediaDevices.getUserMedia(want(id)); }
  catch { try { stream = await navigator.mediaDevices.getUserMedia(want('')); } catch {} }

  if (mic) mic.getTracks().forEach((t) => t.stop());
  mic = stream;
  const track = micTrack();
  if (track) track.enabled = !muted;
  $('micError').hidden = !!track;
  meterMe.attach(mic);
  if (pc) { const s = pc.getSenders()[0]; if (s) s.replaceTrack(track).catch(() => {}); }
  for (const o of obs.values()) if (o.who === 'me') o.sender.replaceTrack(track).catch(() => {});
}

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const fill = (sel, kind, key, fallback) => {
    const want = sel.value || saved(key, '');
    sel.innerHTML = '';
    const list = devices.filter((d) => d.kind === kind && d.deviceId !== 'communications');
    list.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId === 'default' ? '' : d.deviceId;
      o.textContent = d.label || `${fallback} ${i + 1}`;
      sel.appendChild(o);
    });
    if ([...sel.options].some((o) => o.value === want)) sel.value = want;
  };
  fill($('micSel'), 'audioinput', 'mic', 'Microphone');
  fill($('outSel'), 'audiooutput', 'out', 'Speakers');
}

async function applyOutput() {
  try { await remoteAudio.setSinkId($('outSel').value || 'default'); } catch {}
}

$('micSel').onchange = () => { save('mic', $('micSel').value); openMic(); };
$('outSel').onchange = () => { save('out', $('outSel').value); applyOutput(); };
$('studio').onchange = () => { save('studio', $('studio').checked); openMic(); };
$('volume').oninput = () => { remoteAudio.volume = +$('volume').value; save('volume', remoteAudio.volume); };
$('mute').onclick = () => {
  muted = !muted;
  const t = micTrack();
  if (t) t.enabled = !muted;
  $('mute').textContent = muted ? 'Unmute' : 'Mute';
  $('mute').classList.toggle('on', muted);
};
navigator.mediaDevices.addEventListener('devicechange', listDevices);

// ---------- what the window shows ----------

let flash = null;
function setState(next, message) {
  state = next;
  api.send('busy', state !== 'idle' && state !== 'searching');
  const s = $('status');
  const text = {
    idle: 'Ready. Open LilVoice on the other computer, then press Call.',
    searching: 'Looking for the other computer…',
    calling: `Calling ${peerName}…`,
    ringing: `${peerName} is calling`,
    connecting: `Connecting to ${peerName}…`,
    incall: `In a call with ${peerName}`,
  }[state];
  clearTimeout(flash);
  s.className = state === 'incall' ? 'good' : message ? 'warn' : '';
  s.textContent = message || text;
  if (message) flash = setTimeout(() => { if (state === next) { s.className = ''; s.textContent = text; } }, 5000);

  const ringing = state === 'ringing';
  $('call').hidden = ringing;
  $('answer').hidden = !ringing;
  $('decline').hidden = !ringing;
  $('call').textContent = state === 'idle' ? 'Call' : state === 'searching' ? 'Searching…' : state === 'incall' || state === 'connecting' ? 'Hang up' : 'Cancel';
  $('call').disabled = state === 'searching';
  $('call').className = 'big ' + (state === 'idle' || state === 'searching' ? 'go' : 'stop');
  if (state !== 'idle') $('codeBox').hidden = true;
}

function askForCode(hint) {
  $('codeHint').textContent = hint;
  $('codeBox').hidden = false;
  $('codeIn').focus();
}

// ---------- the call ----------

function newCall() {
  const conn = new RTCPeerConnection();
  conn.ontrack = (e) => {
    remoteTrack = e.track;
    const stream = new MediaStream([e.track]);
    remoteAudio.srcObject = stream;
    remoteAudio.play().catch(() => {});
    meterThem.attach(stream);
    for (const o of obs.values()) if (o.who === 'them') o.sender.replaceTrack(remoteTrack).catch(() => {});
  };
  conn.onconnectionstatechange = () => {
    if (conn !== pc) return;
    if (conn.connectionState === 'connected') setState('incall');
    else if (conn.connectionState === 'failed') endCall('The connection was lost.');
  };
  return conn;
}

function endCall(message) {
  if (es) { es.close(); es = null; }
  if (pc) { const old = pc; pc = null; try { old.close(); } catch {} }
  callOrigin = callId = peerId = null;
  remoteTrack = null;
  remoteAudio.srcObject = null;
  meterThem.attach(null);
  for (const o of obs.values()) if (o.who === 'them') o.sender.replaceTrack(null).catch(() => {});
  setState('idle', message);
}

// We are calling them: they send the offer once they press Answer.
function startCall(host) {
  peerName = host.name;
  callOrigin = host.origin;
  setState('calling');
  const stream = (es = new EventSource(`${host.origin}/call?name=${encodeURIComponent(info.name)}`));
  stream.onmessage = async (e) => {
    if (stream !== es) return;
    const m = JSON.parse(e.data);
    if (m.type === 'hello') callId = m.id;
    else if (m.type === 'busy') endCall(`${peerName} is already in a call.`);
    else if (m.type === 'declined') endCall(`${peerName} declined the call.`);
    else if (m.type === 'bye') endCall('Call ended.');
    else if (m.type === 'offer') {
      try {
        setState('connecting');
        const conn = (pc = newCall());
        await conn.setRemoteDescription({ type: 'offer', sdp: hq(m.sdp) });
        const tr = conn.getTransceivers()[0];
        tr.direction = 'sendrecv';
        await tr.sender.replaceTrack(micTrack());
        const answer = await conn.createAnswer();
        await conn.setLocalDescription({ type: 'answer', sdp: hq(answer.sdp) });
        await iceDone(conn);
        if (conn !== pc) return;
        await fetch(`${callOrigin}/signal?id=${callId}`, { method: 'POST', body: JSON.stringify({ type: 'answer', sdp: conn.localDescription.sdp }) });
        tune(conn);
      } catch (err) {
        console.error(err);
        endCall('Could not set up the call.');
      }
    }
  };
  stream.onerror = () => {
    if (stream !== es) return;
    endCall(state === 'calling' ? `Could not reach ${peerName}.` : 'Call ended.');
  };
}

// They are calling us.
api.on('incoming', (id, name) => {
  if (state !== 'idle' && state !== 'searching') { api.send('signal-out', id, { type: 'busy' }); api.send('end-stream', id); return; }
  peerId = id;
  peerName = name;
  setState('ringing');
});

$('answer').onclick = async () => {
  if (state !== 'ringing') return;
  try {
    setState('connecting');
    const conn = (pc = newCall());
    const tr = conn.addTransceiver('audio', { direction: 'sendrecv' });
    await tr.sender.replaceTrack(micTrack());
    const offer = await conn.createOffer();
    await conn.setLocalDescription({ type: 'offer', sdp: hq(offer.sdp) });
    await iceDone(conn);
    if (conn !== pc) return;
    api.send('signal-out', peerId, { type: 'offer', sdp: conn.localDescription.sdp });
  } catch (err) {
    console.error(err);
    hangUp('Could not set up the call.');
  }
};

function hangUp(message) {
  if (peerId !== null) {
    api.send('signal-out', peerId, { type: state === 'ringing' ? 'declined' : 'bye' });
    api.send('end-stream', peerId);
  }
  endCall(message || (state === 'ringing' ? null : 'Call ended.'));
}
$('decline').onclick = () => hangUp();

api.on('peer-gone', (id) => {
  if (id === peerId) { peerId = null; endCall(state === 'ringing' ? `${peerName} hung up.` : 'Call ended.'); }
});

api.on('signal-in', async (id, msg) => {
  if (msg.type !== 'answer') return;
  try {
    if (id === peerId && pc) { await pc.setRemoteDescription({ type: 'answer', sdp: hq(msg.sdp) }); tune(pc); }
    else if (obs.has(id)) { const o = obs.get(id); await o.pc.setRemoteDescription({ type: 'answer', sdp: hq(msg.sdp) }); tune(o.pc); }
  } catch (err) {
    console.error(err);
  }
});

$('call').onclick = async () => {
  if (state !== 'idle') return hangUp();
  $('codeBox').hidden = true;
  setState('searching');
  const host = await api.invoke('find');
  if (state !== 'searching') return; // a call came in meanwhile
  if (host) return startCall(host);
  setState('idle', 'No one found nearby.');
  askForCode('Is LilVoice open on the other computer? If it is on a different wifi, press "Show my code" there and type that code here.');
};

async function callByCode() {
  if (state !== 'idle') return;
  $('codeGo').disabled = true;
  const r = await api.invoke('resolve-code', $('codeIn').value);
  $('codeGo').disabled = false;
  if (state !== 'idle') return;
  if (r.error === 'bad') return askForCode('That code is not right. Codes look like ABCD-1234.');
  if (r.error) return askForCode('Could not reach that computer. Check the code, or the two wifi networks may be kept apart.');
  $('codeIn').value = '';
  startCall(r);
}
$('codeGo').onclick = callByCode;
$('codeIn').onkeydown = (e) => { if (e.key === 'Enter') callByCode(); };

let hideCode = null;
$('showCode').onclick = () => {
  $('myCode').textContent = info.code;
  $('myCode').hidden = false;
  clearTimeout(hideCode);
  hideCode = setTimeout(() => ($('myCode').hidden = true), 10000);
};

// ---------- OBS ----------
// Each OBS browser source opens a page served by this app. We send that page one
// voice: ours ("me") or the other person's ("them"). Silence while no call is on.

api.on('obs-join', async (id, who) => {
  const conn = new RTCPeerConnection();
  const tr = conn.addTransceiver('audio', { direction: 'sendonly' });
  obs.set(id, { pc: conn, who, sender: tr.sender });
  await tr.sender.replaceTrack(who === 'me' ? micTrack() : remoteTrack);
  const offer = await conn.createOffer();
  await conn.setLocalDescription({ type: 'offer', sdp: hq(offer.sdp) });
  await iceDone(conn);
  if (obs.get(id)?.pc === conn) api.send('signal-out', id, { type: 'offer', sdp: conn.localDescription.sdp });
});

api.on('obs-leave', (id) => {
  const o = obs.get(id);
  if (!o) return;
  obs.delete(id);
  try { o.pc.close(); } catch {}
});

for (const b of document.querySelectorAll('[data-obs]')) {
  b.onclick = () => {
    api.send('copy', `http://localhost:${info.port}/obs/${b.dataset.obs}`);
    const label = b.textContent;
    b.textContent = 'Copied';
    setTimeout(() => (b.textContent = label), 1200);
  };
}

// ---------- start ----------

(async () => {
  info = await api.invoke('info');
  $('studio').checked = saved('studio', true);
  $('volume').value = remoteAudio.volume = saved('volume', 1);
  await openMic(); // also unlocks device names
  await listDevices();
  if ($('micSel').value) await openMic(); // a remembered microphone other than the default
  await applyOutput();
  setState('idle');
})();

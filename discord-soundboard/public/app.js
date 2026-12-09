'use strict';

// Plain JavaScript, no build step. The server pushes the full state over a WebSocket
// whenever something changes; buttons call small JSON endpoints under /api.

const $ = (id) => document.getElementById(id);
const els = {
  login: $('login'), loginMessage: $('login-message'), panel: $('panel'),
  guildName: $('guild-name'), userName: $('user-name'), userAvatar: $('user-avatar'),
  logout: $('logout'), live: $('live'), status: $('status'), statusText: $('status-text'),
  channel: $('channel'), join: $('join'), leave: $('leave'), stop: $('stop'),
  nowPlaying: $('now-playing'), nowPlayingText: $('now-playing-text'),
  search: $('search'), sounds: $('sounds'), empty: $('empty'), toast: $('toast'),
  upload: $('upload'), uploadFile: $('upload-file'), uploadButton: $('upload-button'),
};

const LOGIN_MESSAGES = {
  'not-member': "You need to be a member of the bot's server to use this panel.",
  'missing-role': "You don't have the role needed to use this panel.",
  failed: 'Login failed. Please try again.',
  cancelled: 'Login was cancelled.',
};

let state = null;
let socket = null;
let retryDelay = 1000;
let renderedSounds = '';
let renderedChannels = '';
let chosenChannel = null;
let lastConnectedChannel = null;
let joining = false;

// ------------------------------------------------------------------ startup

async function init() {
  const loginResult = new URLSearchParams(location.search).get('login');
  if (loginResult) history.replaceState(null, '', location.pathname);

  const me = await getJson('/api/me');
  if (!me) {
    toast("Can't reach the bot. Retrying…");
    setTimeout(init, 3000);
    return;
  }
  if (!me.user) return showLogin(loginResult);
  showPanel(me);
  connect();
}

function showLogin(reason) {
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  const message = LOGIN_MESSAGES[reason];
  els.loginMessage.textContent = message || '';
  els.loginMessage.hidden = !message;
  els.panel.hidden = true;
  els.login.hidden = false;
}

function showPanel(me) {
  els.userName.textContent = me.user.name;
  els.upload.hidden = !me.fileUploadEnabled;
  if (me.user.avatarUrl) {
    els.userAvatar.src = me.user.avatarUrl;
    els.userAvatar.hidden = false;
  }
  els.logout.hidden = me.authDisabled;
  els.login.hidden = true;
  els.panel.hidden = false;
}

function connect() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(`${protocol}//${location.host}/ws`);
  socket.onopen = () => {
    retryDelay = 1000;
    els.live.classList.add('on');
    els.live.title = 'Live';
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === 'state') {
      state = message.state;
      render();
    }
  };
  socket.onclose = async () => {
    els.live.classList.remove('on');
    els.live.title = 'Reconnecting…';
    socket = null;
    const me = await getJson('/api/me');
    if (me && !me.user) return showLogin(); // session ended
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15000);
  };
}

// ------------------------------------------------------------------ rendering

function render() {
  els.guildName.textContent = state.guildName || 'The bot is not in the server yet';

  const { status, channelName } = state.connection;
  els.status.dataset.status = status;
  els.statusText.textContent =
    status === 'connected' ? `In ${channelName}` :
    status === 'connecting' ? 'Connecting…' : 'Not in a voice channel';

  const channelsKey = JSON.stringify(state.channels);
  // Rebuilding a <select> while it is open closes it, so wait until it loses focus.
  if (channelsKey !== renderedChannels && document.activeElement !== els.channel) {
    renderedChannels = channelsKey;
    renderChannels();
  }
  pickChannel();

  const np = state.nowPlaying;
  els.nowPlaying.classList.toggle('active', !!np);
  if (np) {
    const name = document.createElement('strong');
    name.textContent = np.name;
    els.nowPlayingText.replaceChildren(name, ` played by ${np.by}`);
  } else {
    els.nowPlayingText.textContent = 'Nothing playing';
  }

  const soundsKey = JSON.stringify(state.sounds);
  if (soundsKey !== renderedSounds) {
    renderedSounds = soundsKey;
    renderSounds();
  }
  for (const pad of els.sounds.querySelectorAll('.pad')) {
    pad.classList.toggle('playing', pad.dataset.id === np?.soundId);
  }

  updateButtons();
}

function renderChannels() {
  if (state.channels.length === 0) {
    const option = new Option('No voice channels you can use', '');
    option.disabled = true;
    els.channel.replaceChildren(option);
    return;
  }
  els.channel.replaceChildren(
    ...state.channels.map((c) => {
      let label = c.name;
      if (c.members) label += ` (${c.members} ${c.members === 1 ? 'person' : 'people'})`;
      if (!c.joinable) label += ' · bot has no access';
      const option = new Option(label, c.id);
      option.disabled = !c.joinable;
      return option;
    }),
  );
}

/** Keep the dropdown on a sensible channel: the bot's channel, or the one you picked. */
function pickChannel() {
  const ids = new Set(state.channels.map((c) => c.id));
  const connected = state.connection.channelId;
  if (connected && connected !== lastConnectedChannel) chosenChannel = connected;
  lastConnectedChannel = connected;

  if (!chosenChannel || !ids.has(chosenChannel)) {
    const busiest = state.channels.find((c) => c.joinable && c.members > 0);
    const first = state.channels.find((c) => c.joinable);
    chosenChannel = connected || busiest?.id || first?.id || null;
  }
  if (document.activeElement !== els.channel && chosenChannel) els.channel.value = chosenChannel;
}

function renderSounds() {
  const groups = new Map();
  for (const sound of state.sounds) {
    if (!groups.has(sound.category)) groups.set(sound.category, []);
    groups.get(sound.category).push(sound);
  }

  const sections = [...groups].map(([category, sounds]) => {
    const section = document.createElement('section');
    section.className = 'category';
    if (groups.size > 1) {
      const heading = document.createElement('h2');
      heading.textContent = category || 'Other';
      section.append(heading);
    }
    const grid = document.createElement('div');
    grid.className = 'grid';
    for (const sound of sounds) {
      const pad = document.createElement('button');
      pad.type = 'button';
      pad.className = 'pad';
      pad.dataset.id = sound.id;
      pad.dataset.search = `${sound.name} ${sound.category}`.toLowerCase();
      pad.title = sound.category ? `${sound.category} / ${sound.name}` : sound.name;
      const label = document.createElement('span');
      label.textContent = sound.name;
      pad.append(label);
      grid.append(pad);
    }
    section.append(grid);
    return section;
  });
  els.sounds.replaceChildren(...sections);
  applyFilter();
}

function applyFilter() {
  const query = els.search.value.trim().toLowerCase();
  let shown = 0;
  for (const section of els.sounds.querySelectorAll('.category')) {
    let shownInSection = 0;
    for (const pad of section.querySelectorAll('.pad')) {
      pad.hidden = !!query && !pad.dataset.search.includes(query);
      if (!pad.hidden) shownInSection++;
    }
    section.hidden = shownInSection === 0;
    shown += shownInSection;
  }

  if (!state || state.sounds.length > 0) {
    els.empty.hidden = shown > 0;
    els.empty.textContent = `No sounds match "${els.search.value.trim()}".`;
  } else {
    const folder = document.createElement('code');
    folder.textContent = 'sounds';
    els.empty.replaceChildren(
      'No sounds yet. Upload one below or drop audio files into the ', folder,
      ' folder and they show up here automatically.',
    );
    els.empty.hidden = false;
  }
}

function updateButtons() {
  if (!state) return;
  const { status, channelId } = state.connection;
  const selected = els.channel.value;
  const alreadyThere = status !== 'disconnected' && channelId === selected;

  els.join.disabled = joining || !selected || alreadyThere;
  els.join.textContent = joining ? 'Joining…' : alreadyThere ? 'Joined' : status === 'disconnected' ? 'Join' : 'Move here';
  els.leave.disabled = status === 'disconnected';
  els.stop.disabled = !state.nowPlaying;
  els.sounds.classList.toggle('offline', status !== 'connected');
}

// ------------------------------------------------------------------ actions

async function post(path, body) {
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401) {
      showLogin();
      return false;
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      toast(data.error || `Request failed (${response.status})`);
      return false;
    }
    return true;
  } catch {
    toast("Can't reach the bot.");
    return false;
  }
}

async function getJson(path) {
  try {
    const response = await fetch(path);
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

function play(pad) {
  pad.classList.add('pressed');
  setTimeout(() => pad.classList.remove('pressed'), 120);
  post('/api/play', { soundId: pad.dataset.id });
}

els.sounds.addEventListener('click', (event) => {
  const pad = event.target.closest('.pad');
  if (pad) play(pad);
});

els.channel.addEventListener('change', () => {
  chosenChannel = els.channel.value;
  updateButtons();
});
els.channel.addEventListener('blur', () => state && render());

els.join.addEventListener('click', async () => {
  joining = true;
  updateButtons();
  await post('/api/join', { channelId: els.channel.value });
  joining = false;
  updateButtons();
});
els.leave.addEventListener('click', () => post('/api/leave'));
els.stop.addEventListener('click', () => post('/api/stop'));
els.upload.addEventListener('submit', async (event) => {
  event.preventDefault();
  const file = els.uploadFile.files[0];
  if (!file) return;

  els.uploadButton.disabled = true;
  els.uploadButton.textContent = 'Uploading…';
  try {
    const form = new FormData();
    form.append('file', file);
    const response = await fetch('/api/sounds', { method: 'POST', body: form });
    if (response.status === 401) {
      showLogin();
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data.error || `Upload failed (${response.status})`);
      return;
    }
    els.upload.reset();
    toast(`Uploaded ${data.sound.name}.`);
  } catch {
    toast("Can't reach the bot.");
  } finally {
    els.uploadButton.disabled = false;
    els.uploadButton.textContent = 'Upload';
  }
});
els.logout.addEventListener('click', async () => {
  await post('/auth/logout');
  showLogin();
});

els.search.addEventListener('input', applyFilter);
els.search.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    const first = els.sounds.querySelector('.pad:not([hidden])');
    if (first) play(first);
  }
});

// Keyboard: "/" jumps to search, Esc clears the search or stops the sound.
document.addEventListener('keydown', (event) => {
  if (els.panel.hidden) return;
  const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement;
  if (event.key === '/' && !typing) {
    event.preventDefault();
    els.search.focus();
  } else if (event.key === 'Escape') {
    if (event.target === els.search && els.search.value) {
      els.search.value = '';
      applyFilter();
    } else if (state?.nowPlaying) {
      post('/api/stop');
    }
  }
});

let toastTimer;
function toast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (els.toast.hidden = true), 3500);
}

init();

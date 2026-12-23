
/* ==================================
   SONORA MUSIC APP
   ================================== */

const STORAGE = {
  liked: "sonora_liked",
  recent: "sonora_recent",
  playlists: "sonora_playlists",
  featured: "sonora_featured"
};

const MUSIC_TERMS = /\b(?:music|song|songs|track|tracks|audio|lyrics|soundtrack|ost|album|singer|band|remix|cover|karaoke|instrumental)\b/i;
const CROSSFADE_DURATION = 1800;
const REPEAT_MODES = ["all", "one", "off"];

let liked = loadArray(STORAGE.liked);
let recent = loadArray(STORAGE.recent);
let playlists = loadArray(STORAGE.playlists).filter(
  item => item && typeof item === "object" &&
    typeof item.id === "string" &&
    typeof item.name === "string" &&
    Array.isArray(item.songs)
);
let featured = loadArray(STORAGE.featured).filter(
  item => typeof item === "string" && item.trim()
);
if (!featured.length) featured = [
  "Hindi Hits",
  "Punjabi Hits",
  "English Pop",
  "Bollywood Romantic"
];

let currentResults = [];
let currentPage = "home";
let currentSearchQuery = "";
let currentPlaylist = null;
let activeQueue = [];
let player = null;
let playerReady = false;
let players = [];
let activePlayerIndex = 0;
let pendingCrossfade = null;
let crossfadeTimer = null;
let crossfadeStartTimer = null;
let masterVolume = 80;
let crossfadeEnabled = true;
let repeatMode = "all";
let shuffleEnabled = false;
let shuffleQueueKey = "";
let shuffleUpcoming = [];
let shuffleHistory = [];
let youtubeApiAvailable = false;
let youtubeApiLoading = false;
let currentSong = null;
let currentUser = null;
let csrfToken = "";
let librarySync = Promise.resolve();
let lyricsSongId = "";
let lyricsRequestSongId = "";
let lyricsRequestId = 0;
const lyricsCache = new Map();

function load(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function loadArray(key) {
  const value = load(key, []);
  return Array.isArray(value) ? value : [];
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    toast("Your browser could not save this change.");
  }
  if (currentUser) persistLibrary().catch(() => {});
}

function escapeHTML(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function toast(message) {
  const element = document.getElementById("toast");
  element.textContent = message;
  element.classList.add("show");

  clearTimeout(window.toastTimer);
  window.toastTimer = setTimeout(() => {
    element.classList.remove("show");
  }, 2400);
}

function navigate(page) {
  currentPage = page;

  document.querySelectorAll(".nav").forEach(button => {
    button.classList.toggle(
      "active",
      button.dataset.page === page
    );
  });

  renderPage();
}

document.querySelectorAll(".nav").forEach(button => {
  button.addEventListener("click", () => navigate(button.dataset.page));
});

// 2. YOUTUBE API SEARCH

async function searchMusic(query) {
  query = String(query || "").trim();
  if (!query) {
    toast("Enter a song, artist or genre");
    return;
  }

  currentSearchQuery = query;
  currentPage = "search";

  document.querySelectorAll(".nav").forEach(button => {
    button.classList.toggle(
      "active",
      button.dataset.page === "search"
    );
  });

  const content = document.getElementById("content");

  content.innerHTML = `
    <h1 class="page-title">Search</h1>
    ${searchFormMarkup(query)}
    <p class="muted">Searching for "${escapeHTML(query)}"...</p>
  `;

  try {
    const data = await apiRequest(
      "/api/music/search?q=" + encodeURIComponent(query)
    );
    if (!Array.isArray(data.results)) {
      throw new Error("The server returned invalid music search results.");
    }

    currentResults = data.results.filter(song =>
      song &&
      typeof song.id === "string" &&
      typeof song.title === "string" &&
      typeof song.artist === "string" &&
      (
        song.categoryId === "10" ||
        MUSIC_TERMS.test(song.title) ||
        MUSIC_TERMS.test(song.artist)
      )
    );

    renderSearchResults(query);

  } catch (error) {
    content.innerHTML = `
      <h1 class="page-title">Search</h1>
      ${searchFormMarkup(query)}
      <div class="empty">
        <h3>Something went wrong</h3>
        <p>${escapeHTML(error.message)}</p>
        <p>Check the server's YouTube API configuration and try again.</p>
      </div>
    `;
  }
}

// 3. YOUTUBE IFRAME PLAYER

window.onYouTubeIframeAPIReady = function() {
  youtubeApiAvailable = true;
  youtubeApiLoading = false;
  initializeYouTubePlayer();
};

function initializeYouTubePlayer() {
  if (!currentUser || player) return;

  if (window.location.protocol === "file:") {
    toast("Open the site through a local web server for YouTube playback.");
    return;
  }

  if (!youtubeApiAvailable) {
    if (youtubeApiLoading) return;
    youtubeApiLoading = true;
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = () => {
      youtubeApiLoading = false;
      toast("YouTube player could not be loaded.");
    };
    document.head.appendChild(script);
    return;
  }

  let readyCount = 0;
  const createPlayer = (index, elementId) => new YT.Player(elementId, {
    width: "100%",
    height: "100%",
    videoId: "",
    playerVars: {
      playsinline: 1,
      controls: 1,
      rel: 0
    },
    events: {
      onReady: function(event) {
        players[index] = event.target;
        event.target.setVolume(index === activePlayerIndex ? masterVolume : 0);
        readyCount += 1;
        if (readyCount === 2) {
          player = players[activePlayerIndex];
          playerReady = true;
          updatePlayPauseButton(false);
        }
      },
      onError: function() {
        if (pendingCrossfade && pendingCrossfade.toIndex === index) {
          cancelCrossfade();
          toast("This video cannot be played. Try another song.");
        } else {
          toast("This video cannot be played. Try another song.");
        }
      },
      onStateChange: event => onPlayerStateChange(event, index)
    }
  });

  // Two YouTube players are needed to overlap tracks while ramping their API volumes.
  players = [
    createPlayer(0, "youtubePlayer"),
    createPlayer(1, "youtubePlayerSecondary")
  ];
}

function onPlayerStateChange(event, index) {
  const transition = pendingCrossfade;
  const isIncoming = transition && transition.toIndex === index;
  const isActive = index === activePlayerIndex;

  if (event.data === YT.PlayerState.ENDED) {
    if (isIncoming && transition.started) {
      finishCrossfade();
      playNextTrack(true);
    } else if (!transition && isActive) {
      playNextTrack(true);
    }
    return;
  }

  if (!isActive && !isIncoming) return;

  if (event.data === YT.PlayerState.BUFFERING) {
    setPlayerStatus(
      isIncoming ? "Loading next track…" : "Buffering…",
      isActive
    );
    return;
  }

  if (event.data === YT.PlayerState.PLAYING && isIncoming) {
    beginCrossfade();
  }

  if (event.data !== YT.PlayerState.PLAYING) {
    const incomingIsBuffering = pendingCrossfade &&
      players[pendingCrossfade.toIndex]?.getPlayerState() === YT.PlayerState.BUFFERING;
    if (incomingIsBuffering) {
      setPlayerStatus("Loading next track…");
    } else if (pendingCrossfade?.started) {
      setPlayerStatus("Crossfading tracks…");
    } else {
      clearPlayerStatus();
    }
  } else if (pendingCrossfade?.started) {
    setPlayerStatus("Crossfading tracks…");
  } else {
    clearPlayerStatus();
  }

  const activeIsPlaying =
    players[activePlayerIndex]?.getPlayerState() === YT.PlayerState.PLAYING;
  const incomingIsPlaying = pendingCrossfade &&
    players[pendingCrossfade.toIndex]?.getPlayerState() === YT.PlayerState.PLAYING;
  updatePlayPauseButton(activeIsPlaying || incomingIsPlaying);
}

function playSong(id) {
  const song = currentResults.find(item => item.id === id) ||
    liked.find(item => item.id === id) ||
    recent.find(item => item.id === id) ||
    playlists.flatMap(p => p.songs || []).find(item => item.id === id);

  if (!song) return;
  if (!activeQueue.some(item => item.id === song.id)) {
    activeQueue = [];
  }

  if (!playerReady || !player) {
    toast("YouTube player is still loading. Try again shortly.");
    return;
  }

  if (pendingCrossfade) finishCrossfade();

  if (currentSong && currentSong.id === song.id) {
    const state = player.getPlayerState();
    if (state === YT.PlayerState.ENDED) {
      player.seekTo(0, true);
      player.playVideo();
      rememberSong(song);
    } else if (state !== YT.PlayerState.PLAYING) {
      player.playVideo();
    }
    return;
  }

  const activeState = player.getPlayerState();
  if (
    !currentSong ||
    activeState !== YT.PlayerState.PLAYING ||
    !crossfadeEnabled
  ) {
    player.setVolume(masterVolume);
    player.loadVideoById(song.id);
    currentSong = song;
    showNowPlaying(song);
    rememberSong(song);
    return;
  }

  const toIndex = 1 - activePlayerIndex;
  const incomingPlayer = players[toIndex];
  if (!incomingPlayer) {
    player.loadVideoById(song.id);
    currentSong = song;
    showNowPlaying(song);
    rememberSong(song);
    return;
  }

  pendingCrossfade = {
    fromIndex: activePlayerIndex,
    toIndex,
    song,
    started: false,
    startedAt: 0
  };
  crossfadeStartTimer = setTimeout(() => {
    if (pendingCrossfade && !pendingCrossfade.started) {
      cancelCrossfade();
      toast("The next track did not start. Continuing the current track.");
    }
  }, 12000);
  incomingPlayer.setVolume(0);
  showNowPlaying(song);
  incomingPlayer.loadVideoById(song.id);
}

function showNowPlaying(song) {
  document.getElementById("playerTitle").textContent = song.title;
  document.getElementById("playerArtist").textContent = song.artist;
  const likeButton = document.getElementById("fullPlayerLikeButton");
  if (likeButton) {
    const isLiked = liked.some(item => item.id === song.id);
    likeButton.textContent = isLiked ? "♥ Liked" : "♡ Like";
    likeButton.classList.toggle("liked", isLiked);
  }
  document.getElementById("openFullPlayerButton").setAttribute(
    "aria-label",
    `Open full-screen player for ${song.title}`
  );
  const cover = document.getElementById("nowPlayingCover");
  cover.innerHTML = song.thumbnail
    ? `<img src="${escapeHTML(song.thumbnail)}" alt="">`
    : "♫";
  document.getElementById("fullPlayerTitle").textContent = song.title;
  document.getElementById("fullPlayerArtist").textContent = song.artist;
  const fullArtwork = document.getElementById("fullPlayerArtwork");
  const artworkFallback = document.getElementById("fullPlayerArtworkFallback");
  if (song.thumbnail) {
    fullArtwork.src = song.thumbnail;
    fullArtwork.alt = `${song.title} artwork`;
    fullArtwork.hidden = false;
    artworkFallback.hidden = true;
  } else {
    fullArtwork.removeAttribute("src");
    fullArtwork.alt = "";
    fullArtwork.hidden = true;
    artworkFallback.hidden = false;
  }
  if (!document.getElementById("lyricsPanel").hidden && lyricsSongId !== song.id) {
    loadLyrics(song);
  }
  renderUpNext();
}

function setLyricsMessage(message) {
  const element = document.getElementById("lyricsMessage");
  element.textContent = message;
  element.hidden = !message;
}

function renderGeniusLink(result) {
  const linesElement = document.getElementById("lyricsLines");
  linesElement.replaceChildren();

  if (result.url) {
    const link = document.createElement("a");
    link.className = "genius-link";
    link.href = result.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open lyrics on Genius ↗";
    linesElement.append(link);
    setLyricsMessage("Lyrics are hosted on Genius. Synchronized in-app lyrics aren’t available through its API.");
    return;
  }

  setLyricsMessage("No matching Genius page was found.");
}

async function loadLyrics(song) {
  const panel = document.getElementById("lyricsPanel");
  if (!song || panel.hidden || lyricsRequestSongId === song.id) return;

  lyricsSongId = song.id;
  lyricsRequestSongId = song.id;
  const requestId = ++lyricsRequestId;
  document.getElementById("lyricsTitle").textContent = song.title;
  document.getElementById("lyricsSubtitle").textContent = song.artist;

  const cached = lyricsCache.get(song.id);
  if (cached) {
    renderGeniusLink(cached);
    lyricsRequestSongId = "";
    return;
  }

  document.getElementById("lyricsLines").replaceChildren();
  setLyricsMessage("Finding lyrics…");

  try {
    const params = new URLSearchParams({
      artist: song.artist,
      title: song.title
    });
    const result = await apiRequest("/api/lyrics?" + params.toString());
    if (requestId !== lyricsRequestId) return;

    lyricsCache.set(song.id, result);
    renderGeniusLink(result);
  } catch (error) {
    if (requestId === lyricsRequestId) {
      setLyricsMessage(error.message || "Could not load lyrics. Try again.");
    }
  } finally {
    if (requestId === lyricsRequestId) lyricsRequestSongId = "";
  }
}

function setPlayerStatus(message, isBuffering = false) {
  const status = document.getElementById("playerStatus");
  status.textContent = message;
  ["playPauseButton", "modalPlayPauseButton"].forEach(id => {
    document.getElementById(id).classList.toggle("is-buffering", isBuffering);
  });
  if (isBuffering) {
    ["playPauseButton", "modalPlayPauseButton"].forEach(id => {
      const button = document.getElementById(id);
      button.textContent = "…";
      button.setAttribute("aria-label", "Buffering");
    });
    return;
  }

  const activeIsPlaying =
    players[activePlayerIndex]?.getPlayerState() === YT.PlayerState.PLAYING;
  const incomingIsPlaying = pendingCrossfade &&
    players[pendingCrossfade.toIndex]?.getPlayerState() === YT.PlayerState.PLAYING;
  updatePlayPauseButton(activeIsPlaying || incomingIsPlaying);
}

function clearPlayerStatus() {
  document.getElementById("playerStatus").textContent = "";
  ["playPauseButton", "modalPlayPauseButton"].forEach(id => {
    document.getElementById(id).classList.remove("is-buffering");
  });
}

function rememberSong(song) {
  recent = [
    song,
    ...recent.filter(item => item.id !== song.id)
  ].slice(0, 30);

  save(STORAGE.recent, recent);
  toast("Now playing: " + song.title);
}

function playSongList(songs) {
  if (!Array.isArray(songs) || !songs.length) {
    toast("This list has no songs.");
    return;
  }

  activeQueue = songs.filter((song, index, all) =>
    song && song.id && all.findIndex(item => item.id === song.id) === index
  );
  currentResults = activeQueue;
  playSong(activeQueue[0].id);
}

function beginCrossfade() {
  const transition = pendingCrossfade;
  if (!transition || transition.started) return;

  transition.started = true;
  transition.startedAt = Date.now();
  setPlayerStatus("Crossfading tracks…");
  clearTimeout(crossfadeStartTimer);
  crossfadeStartTimer = null;

  clearInterval(crossfadeTimer);
  crossfadeTimer = setInterval(() => {
    if (pendingCrossfade !== transition) {
      clearInterval(crossfadeTimer);
      return;
    }

    const progress = Math.min(
      1,
      (Date.now() - transition.startedAt) / CROSSFADE_DURATION
    );
    const outgoingPlayer = players[transition.fromIndex];
    const incomingPlayer = players[transition.toIndex];
    outgoingPlayer.setVolume(Math.round(masterVolume * (1 - progress)));
    incomingPlayer.setVolume(Math.round(masterVolume * progress));

    if (progress === 1) finishCrossfade();
  }, 50);
}

function finishCrossfade() {
  const transition = pendingCrossfade;
  if (!transition) return;

  clearInterval(crossfadeTimer);
  crossfadeTimer = null;
  clearTimeout(crossfadeStartTimer);
  crossfadeStartTimer = null;
  activePlayerIndex = transition.toIndex;
  player = players[activePlayerIndex];
  currentSong = transition.song;
  player.setVolume(masterVolume);
  players[transition.fromIndex].setVolume(0);
  players[transition.fromIndex].pauseVideo();
  pendingCrossfade = null;
  clearPlayerStatus();
  showNowPlaying(currentSong);
  rememberSong(currentSong);
  updatePlayPauseButton(player.getPlayerState() === YT.PlayerState.PLAYING);
}

function cancelCrossfade() {
  const transition = pendingCrossfade;
  if (!transition) return;

  clearInterval(crossfadeTimer);
  crossfadeTimer = null;
  clearTimeout(crossfadeStartTimer);
  crossfadeStartTimer = null;
  pendingCrossfade = null;
  if (
    shuffleQueueKey &&
    shuffleHistory[shuffleHistory.length - 1] === transition.song.id
  ) {
    shuffleHistory.pop();
    shuffleUpcoming = shuffleUpcoming.filter(id => id !== transition.song.id);
    shuffleUpcoming.unshift(transition.song.id);
  }
  const incomingPlayer = players[transition.toIndex];
  incomingPlayer.pauseVideo();
  incomingPlayer.setVolume(0);
  player = players[activePlayerIndex];
  player.setVolume(masterVolume);
  clearPlayerStatus();
  if (currentSong) showNowPlaying(currentSong);
  updatePlayPauseButton(player.getPlayerState() === YT.PlayerState.PLAYING);
}

function getPlaybackPlayer() {
  return pendingCrossfade?.started
    ? players[pendingCrossfade.toIndex]
    : player;
}

function updatePlayPauseButton(isPlaying) {
  ["playPauseButton", "modalPlayPauseButton"].forEach(id => {
    const button = document.getElementById(id);
    if (!button) return;
    button.classList.remove("is-buffering");
    button.textContent = isPlaying ? "Ⅱ" : "▶";
    button.setAttribute("aria-label", isPlaying ? "Pause" : "Play");
  });
}

function getPlaybackQueue() {
  if (activeQueue.length) {
    return activeQueue.filter((song, index, all) =>
      song && song.id && all.findIndex(item => item.id === song.id) === index
    );
  }
  const queue = [
    ...currentResults,
    ...recent,
    ...liked,
    ...playlists.flatMap(playlist => playlist.songs || [])
  ];
  return queue.filter((song, index, all) =>
    song && song.id && all.findIndex(item => item.id === song.id) === index
  );
}

function getUpcomingTracks(limit = 6) {
  const queue = getPlaybackQueue();
  const song = pendingCrossfade?.song || currentSong;
  if (!queue.length) return [];
  if (!song) return queue.slice(0, limit);
  if (repeatMode === "one") return [song];

  if (shuffleEnabled) {
    syncShuffleCurrent(queue, song);
    let upcomingIds = shuffleUpcoming.filter(id => id !== song.id);
    if (!upcomingIds.length && repeatMode === "all") {
      upcomingIds = shuffleSongs(
        queue.filter(item => item.id !== song.id)
      ).map(item => item.id);
    }
    return upcomingIds
      .map(id => queue.find(item => item.id === id))
      .filter(Boolean)
      .slice(0, limit);
  }

  const currentIndex = queue.findIndex(item => item.id === song.id);
  if (currentIndex < 0) {
    return shuffleSongs(queue).slice(0, limit);
  }
  const upcoming = queue.slice(currentIndex + 1);
  if (repeatMode === "all") {
    upcoming.push(...queue.slice(0, currentIndex + 1));
  }
  if (!activeQueue.length && upcoming.length > limit) {
    return shuffleSongs(upcoming.filter(item => item.id !== song.id)).slice(0, limit);
  }
  return upcoming.slice(0, limit);
}

function renderUpNext() {
  const list = document.getElementById("upNextList");
  if (!list) return;
  const tracks = getUpcomingTracks();
  list.replaceChildren();
  document.getElementById("upNextCount").textContent =
    `${tracks.length} ${tracks.length === 1 ? "track" : "tracks"}`;

  if (!tracks.length) {
    const empty = document.createElement("li");
    empty.className = "up-next-empty";
    empty.textContent = currentSong
      ? "No more tracks in the queue."
      : "Play a song to start your queue.";
    list.append(empty);
    return;
  }

  tracks.forEach((song, index) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "up-next-track";
    button.dataset.songId = song.id;
    button.setAttribute("aria-label", `Play ${song.title} by ${song.artist}`);

    if (song.thumbnail) {
      const artwork = document.createElement("img");
      artwork.className = "up-next-artwork";
      artwork.src = song.thumbnail;
      artwork.alt = "";
      button.append(artwork);
    } else {
      const artwork = document.createElement("span");
      artwork.className = "up-next-artwork up-next-artwork-fallback";
      artwork.textContent = "♫";
      artwork.setAttribute("aria-hidden", "true");
      button.append(artwork);
    }

    const trackInfo = document.createElement("span");
    trackInfo.className = "up-next-track-info";
    const title = document.createElement("strong");
    title.textContent = song.title;
    const artist = document.createElement("small");
    artist.textContent = song.artist;
    trackInfo.append(title, artist);

    const position = document.createElement("span");
    position.className = "up-next-position";
    position.textContent = String(index + 1);
    button.append(trackInfo, position);
    item.append(button);
    list.append(item);
  });
}

function shuffleSongs(songs) {
  const shuffled = songs.slice();
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

function prepareShuffleQueue(queue, song) {
  const queueKey = queue.map(item => item.id).sort().join("|");
  if (queueKey === shuffleQueueKey) return;

  shuffleQueueKey = queueKey;
  shuffleHistory = song ? [song.id] : [];
  shuffleUpcoming = shuffleSongs(
    queue.filter(item => !song || item.id !== song.id)
  ).map(item => item.id);
}

function syncShuffleCurrent(queue, song) {
  prepareShuffleQueue(queue, song);
  if (song && shuffleHistory[shuffleHistory.length - 1] !== song.id) {
    shuffleUpcoming = shuffleUpcoming.filter(id => id !== song.id);
    shuffleHistory.push(song.id);
    shuffleHistory = shuffleHistory.slice(-100);
  }
}

function getShuffledTrack(queue, song, direction) {
  syncShuffleCurrent(queue, song);

  if (direction < 0) {
    if (shuffleHistory.length < 2) return null;
    const currentId = shuffleHistory.pop();
    if (currentId) shuffleUpcoming.unshift(currentId);
    const previousId = shuffleHistory[shuffleHistory.length - 1];
    return queue.find(item => item.id === previousId) || null;
  }

  if (!shuffleUpcoming.length) {
    if (repeatMode !== "all") return null;
    shuffleUpcoming = shuffleSongs(
      queue.filter(item => !song || item.id !== song.id)
    ).map(item => item.id);
    if (!shuffleUpcoming.length) return song || null;
  }

  const nextId = shuffleUpcoming.shift();
  if (nextId) {
    shuffleHistory.push(nextId);
    shuffleHistory = shuffleHistory.slice(-100);
  }
  return queue.find(item => item.id === nextId) || null;
}

function playNextTrack(automatic = false) {
  const queue = getPlaybackQueue();
  if (!queue.length) {
    updatePlayPauseButton(false);
    return;
  }

  const song = pendingCrossfade?.song || currentSong;
  const currentIndex = song
    ? queue.findIndex(item => item.id === song.id)
    : -1;
  if (automatic && repeatMode === "one" && song) {
    const playbackPlayer = getPlaybackPlayer();
    playbackPlayer.seekTo(0, true);
    playbackPlayer.playVideo();
    updatePlayPauseButton(true);
    return;
  }
  if (
    automatic &&
    !shuffleEnabled &&
    repeatMode === "off" &&
    currentIndex === queue.length - 1
  ) {
    updatePlayPauseButton(false);
    return;
  }
  if (shuffleEnabled) {
    const nextSong = getShuffledTrack(queue, song, 1);
    if (!nextSong) {
      if (automatic) updatePlayPauseButton(false);
      return;
    }
    currentResults = queue;
    playSong(nextSong.id);
    return;
  }
  const nextIndex = currentIndex < 0
    ? 0
    : (currentIndex + 1) % queue.length;

  currentResults = queue;
  playSong(queue[nextIndex].id);
}

function stepSong(direction) {
  const song = pendingCrossfade?.song || currentSong;
  if (!song) return;
  const queue = getPlaybackQueue();
  if (!queue.length) return;
  if (shuffleEnabled) {
    const nextSong = getShuffledTrack(queue, song, direction);
    if (!nextSong) return;
    currentResults = queue;
    playSong(nextSong.id);
    return;
  }
  const currentIndex = queue.findIndex(item => item.id === song.id);
  const nextIndex = currentIndex < 0
    ? 0
    : (currentIndex + direction + queue.length) % queue.length;
  currentResults = queue;
  playSong(queue[nextIndex].id);
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const minutes = Math.floor(seconds / 60);
  const remaining = Math.floor(seconds % 60);
  return `${minutes}:${String(remaining).padStart(2, "0")}`;
}

function togglePlayback() {
  if (!playerReady || !player) {
    toast("YouTube player is still loading");
    return;
  }
  if (pendingCrossfade) finishCrossfade();

  const state = player.getPlayerState();
  if (
    state === YT.PlayerState.PLAYING ||
    state === YT.PlayerState.BUFFERING
  ) {
    player.pauseVideo();
  } else if (currentSong) {
    player.playVideo();
  } else {
    toast("Choose a song to begin");
  }
}

document.getElementById("playPauseButton").addEventListener("click", togglePlayback);
document.getElementById("modalPlayPauseButton").addEventListener("click", togglePlayback);

document.getElementById("previousButton").addEventListener("click", () => stepSong(-1));
document.getElementById("nextButton").addEventListener("click", () => stepSong(1));
document.getElementById("modalPreviousButton").addEventListener("click", () => stepSong(-1));
document.getElementById("modalNextButton").addEventListener("click", () => stepSong(1));

function seekToProgress(event) {
  if (!playerReady || !player) return;
  const playbackPlayer = getPlaybackPlayer();
  const duration = playbackPlayer.getDuration() || 0;
  playbackPlayer.seekTo(duration * Number(event.target.value) / 100, true);
}

document.getElementById("progressBar").addEventListener("input", seekToProgress);
document.getElementById("modalProgressBar").addEventListener("input", seekToProgress);

function setMasterVolume(event) {
  if (playerReady && player) {
    masterVolume = Number(event.target.value);
    document.getElementById("volumeBar").value = String(masterVolume);
    document.getElementById("modalVolumeBar").value = String(masterVolume);
    if (pendingCrossfade?.started) {
      const progress = Math.min(
        1,
        (Date.now() - pendingCrossfade.startedAt) / CROSSFADE_DURATION
      );
      players[pendingCrossfade.fromIndex].setVolume(
        Math.round(masterVolume * (1 - progress))
      );
      players[pendingCrossfade.toIndex].setVolume(
        Math.round(masterVolume * progress)
      );
    } else {
      player.setVolume(masterVolume);
    }
  }
}

document.getElementById("volumeBar").addEventListener("input", setMasterVolume);
document.getElementById("modalVolumeBar").addEventListener("input", setMasterVolume);

setInterval(() => {
  if (!playerReady || !player) return;
  const playbackPlayer = getPlaybackPlayer();
  const duration = playbackPlayer.getDuration() || 0;
  const elapsed = playbackPlayer.getCurrentTime() || 0;
  const progress = duration ? (elapsed / duration) * 100 : 0;
  maybeStartAutomaticCrossfade(elapsed, duration);

  document.getElementById("progressBar").value = String(progress);
  document.getElementById("modalProgressBar").value = String(progress);
  document.getElementById("elapsedTime").textContent = formatTime(elapsed);
  document.getElementById("durationTime").textContent = formatTime(duration);
  document.getElementById("modalElapsedTime").textContent = formatTime(elapsed);
  document.getElementById("modalDurationTime").textContent = formatTime(duration);
}, 500);

function maybeStartAutomaticCrossfade(elapsed, duration) {
  if (
    !crossfadeEnabled ||
    pendingCrossfade ||
    repeatMode === "one" ||
    !currentSong ||
    duration <= 0 ||
    duration - elapsed > CROSSFADE_DURATION / 1000
  ) {
    return;
  }

  const queue = getPlaybackQueue();
  const currentIndex = queue.findIndex(song => song.id === currentSong.id);
  if (
    currentIndex < 0 ||
    (!shuffleEnabled && repeatMode === "off" && currentIndex === queue.length - 1)
  ) {
    return;
  }

  const nextSong = shuffleEnabled
    ? getShuffledTrack(queue, currentSong, 1)
    : queue[(currentIndex + 1) % queue.length];
  if (!nextSong || nextSong.id === currentSong.id) return;

  currentResults = queue;
  playSong(nextSong.id);
}

function updatePlayerModeControls() {
  const crossfadeToggle = document.getElementById("crossfadeToggle");
  crossfadeToggle.setAttribute("aria-checked", String(crossfadeEnabled));
  crossfadeToggle.classList.toggle("is-on", crossfadeEnabled);

  const repeatLabel = repeatMode === "all"
    ? "Repeat All"
    : repeatMode === "one"
      ? "Repeat One"
      : "Repeat Off";
  const repeatToggle = document.getElementById("repeatToggle");
  repeatToggle.setAttribute("aria-pressed", String(repeatMode !== "off"));
  repeatToggle.setAttribute("aria-label", `Repeat mode: ${repeatMode}`);
  document.getElementById("repeatModeLabel").textContent = repeatLabel;
  repeatToggle.classList.toggle("is-on", repeatMode !== "off");

  const shuffleToggle = document.getElementById("shuffleToggle");
  shuffleToggle.setAttribute("aria-pressed", String(shuffleEnabled));
  shuffleToggle.setAttribute(
    "aria-label",
    shuffleEnabled ? "Shuffle on" : "Shuffle off"
  );
  document.getElementById("shuffleModeLabel").textContent =
    shuffleEnabled ? "Shuffle On" : "Shuffle Off";
  shuffleToggle.classList.toggle("is-on", shuffleEnabled);
  renderUpNext();
}

document.getElementById("crossfadeToggle").addEventListener("click", () => {
  crossfadeEnabled = !crossfadeEnabled;
  updatePlayerModeControls();
});

document.getElementById("shuffleToggle").addEventListener("click", () => {
  shuffleEnabled = !shuffleEnabled;
  shuffleQueueKey = "";
  shuffleUpcoming = [];
  shuffleHistory = [];
  if (shuffleEnabled) {
    prepareShuffleQueue(
      getPlaybackQueue(),
      pendingCrossfade?.song || currentSong
    );
  }
  updatePlayerModeControls();
});

document.getElementById("repeatToggle").addEventListener("click", () => {
  const currentIndex = REPEAT_MODES.indexOf(repeatMode);
  repeatMode = REPEAT_MODES[(currentIndex + 1) % REPEAT_MODES.length];
  updatePlayerModeControls();
});

let modalReturnFocus = null;
function openFullPlayer() {
  const modal = document.getElementById("fullPlayerModal");
  if (!modal.hidden) return;
  modalReturnFocus = document.activeElement;
  modal.hidden = false;
  renderUpNext();
  document.getElementById("openFullPlayerButton").setAttribute("aria-expanded", "true");
  document.body.classList.add("full-player-open");
  document.getElementById("closeFullPlayerButton").focus();
}

function closeFullPlayer() {
  const modal = document.getElementById("fullPlayerModal");
  if (modal.hidden) return;
  modal.hidden = true;
  document.getElementById("openFullPlayerButton").setAttribute("aria-expanded", "false");
  document.body.classList.remove("full-player-open");
  if (modalReturnFocus && typeof modalReturnFocus.focus === "function") {
    modalReturnFocus.focus();
  }
}

document.getElementById("musicPlayer").addEventListener("click", event => {
  if (event.target.closest("button, input, a")) return;
  openFullPlayer();
});
document.getElementById("openFullPlayerButton").addEventListener("click", openFullPlayer);
document.getElementById("closeFullPlayerButton").addEventListener("click", closeFullPlayer);
document.getElementById("fullPlayerModal").addEventListener("click", event => {
  if (event.target === event.currentTarget) closeFullPlayer();
});
document.getElementById("upNextList").addEventListener("click", event => {
  const track = event.target.closest("[data-song-id]");
  if (track) playSong(track.dataset.songId);
});

document.addEventListener("keydown", event => {
  const modal = document.getElementById("fullPlayerModal");
  if (modal.hidden) return;
  if (event.key === "Escape") {
    closeFullPlayer();
    return;
  }
  if (event.key !== "Tab") return;

  const focusable = [...modal.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), a[href]'
  )].filter(element => !element.hidden);
  if (!focusable.length) return;

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

updatePlayerModeControls();

function toggleLyricsPanel() {
  const panel = document.getElementById("lyricsPanel");
  panel.hidden = !panel.hidden;
  ["lyricsButton", "fullPlayerLyricsButton"].forEach(id => {
    document.getElementById(id).setAttribute("aria-expanded", String(!panel.hidden));
  });
  if (panel.hidden) {
    lyricsRequestId += 1;
    lyricsRequestSongId = "";
  } else if (currentSong) {
    loadLyrics(currentSong);
  } else {
    document.getElementById("lyricsTitle").textContent = "Lyrics";
    document.getElementById("lyricsSubtitle").textContent = "";
    setLyricsMessage("Choose a song to view its lyrics.");
  }
}

document.getElementById("lyricsButton").addEventListener("click", toggleLyricsPanel);
document.getElementById("fullPlayerLyricsButton").addEventListener("click", toggleLyricsPanel);

document.getElementById("closeLyricsButton").addEventListener("click", () => {
  document.getElementById("lyricsPanel").hidden = true;
  ["lyricsButton", "fullPlayerLyricsButton"].forEach(id => {
    document.getElementById(id).setAttribute("aria-expanded", "false");
  });
  lyricsRequestId += 1;
  lyricsRequestSongId = "";
});

// 4. LIKE SONGS

function toggleLike(id) {
  const song = currentResults.find(item => item.id === id) ||
    recent.find(item => item.id === id) ||
    playlists.flatMap(p => p.songs || []).find(item => item.id === id) ||
    liked.find(item => item.id === id);

  if (!song) return;

  const exists = liked.some(item => item.id === id);

  if (exists) {
    liked = liked.filter(item => item.id !== id);
    toast("Removed from Liked Songs");
  } else {
    liked.unshift(song);
    toast("Added to Liked Songs ♡");
  }

  save(STORAGE.liked, liked);
  if (currentSong && currentSong.id === id) showNowPlaying(currentSong);

  if (currentPage === "liked") renderPage();
  else if (currentPage === "search") renderSearchResults();
  else if (currentPage === "home") renderPage();
}

// 5. PLAYLISTS

function createPlaylist() {
  const name = prompt("Enter your playlist name:");

  if (!name || !name.trim()) return;

  const playlist = {
    id: Date.now().toString(),
    name: name.trim(),
    songs: []
  };
  playlists.push(playlist);

  save(STORAGE.playlists, playlists);
  toast("Playlist created!");
  openPlaylist(playlist.id);
}

function openPlaylist(id) {
  currentPlaylist = playlists.find(playlist => playlist.id === id) || null;
  if (!currentPlaylist) {
    navigate("playlists");
    return;
  }
  const content = document.getElementById("content");
  content.innerHTML = `
    <button class="small-btn" data-action="backplaylists">← All Playlists</button>
    <h1 class="page-title">${escapeHTML(currentPlaylist.name)}</h1>
    <p class="muted">${currentPlaylist.songs.length} ${currentPlaylist.songs.length === 1 ? "song" : "songs"}</p>
    ${currentPlaylist.songs.length
      ? `<button class="primary-btn" data-action="playplaylist" data-id="${escapeHTML(currentPlaylist.id)}">▶ Play Playlist</button>`
      : ""}
    <br><br>
    ${trackList(currentPlaylist.songs, currentPlaylist.id)}
  `;
}

function playPlaylist(id) {
  const playlist = playlists.find(item => item.id === id);
  if (!playlist) return;
  playSongList(playlist.songs);
}

function addToPlaylist(id) {
  const song = currentResults.find(item => item.id === id) ||
    liked.find(item => item.id === id) ||
    recent.find(item => item.id === id) ||
    playlists.flatMap(p => p.songs || []).find(item => item.id === id);

  if (!song) return;

  if (!playlists.length) {
    toast("Create a playlist first!");
    return;
  }

  const names = playlists.map((p, i) =>
    `${i + 1}. ${p.name}`
  ).join("\n");

  const choice = prompt(
    "Select a playlist by number:\n" + names
  );

  const index = Number(choice) - 1;
  const playlist = playlists[index];

  if (!playlist) return;

  if (playlist.songs.some(item => item.id === id)) {
    toast("Song already in playlist");
    return;
  }

  playlist.songs.push(song);
  save(STORAGE.playlists, playlists);
  toast("Added to " + playlist.name);
}

function deletePlaylist(id) {
  if (!confirm("Delete this playlist?")) return;

  playlists = playlists.filter(p => p.id !== id);
  save(STORAGE.playlists, playlists);
  renderPage();
  toast("Playlist deleted");
}

function removeFromPlaylist(playlistId, songId) {
  const playlist = playlists.find(p => p.id === playlistId);
  if (!playlist) return;

  playlist.songs = playlist.songs.filter(
    song => song.id !== songId
  );

  save(STORAGE.playlists, playlists);
  renderPage();
}

// 6. MUSIC CARD DESIGN

function card(song) {
  const isLiked = liked.some(item => item.id === song.id);

  return `
    <article class="music-card">
      <div class="cover" data-action="play" data-id="${escapeHTML(song.id)}">
        <img src="${escapeHTML(song.thumbnail)}"
             alt="${escapeHTML(song.title)}"
             loading="lazy">
        <button class="cover-play"
                aria-label="Play ${escapeHTML(song.title)}">▶</button>
      </div>

      <h3>${escapeHTML(song.title)}</h3>
      <p>${escapeHTML(song.artist)}</p>

      <div class="card-actions">
        <button class="small-btn ${isLiked ? "liked" : ""}"
                data-action="like"
                data-id="${escapeHTML(song.id)}">
          ${isLiked ? "♥ Liked" : "♡ Like"}
        </button>

        <button class="small-btn"
                data-action="add"
                data-id="${escapeHTML(song.id)}">
          + Playlist
        </button>
      </div>
    </article>
  `;
}

function searchFormMarkup(query = "") {
  return `
    <form id="searchPageForm" class="search-form">
      <input id="searchPageInput" name="query" type="search"
             value="${escapeHTML(query)}"
             placeholder="Search songs, artists, albums..."
             aria-label="Search songs, artists, albums" required>
      <button class="primary-btn" type="submit">Search</button>
    </form>
  `;
}

function renderSearchResults(query = currentSearchQuery) {
  document.getElementById("content").innerHTML = `
    <h1 class="page-title">Search Music</h1>
    ${searchFormMarkup(query)}
    ${query ? `<p class="muted">Results for ${escapeHTML(query)}</p>` : ""}

    ${
      currentResults.length
      ? `<div class="cards">${currentResults.map(card).join("")}</div>`
      : `<div class="empty"><h3>${query ? "No songs found" : "Find your next favourite"}</h3><p>${query ? "Try another search." : "Search for a song, artist or album to get started."}</p></div>`
    }
  `;
}

// 7. TRACK LIST

function trackList(songs, playlistId = null) {
  if (!Array.isArray(songs) || !songs.length) {
    return `
      <div class="empty">
        <h3>No songs here yet</h3>
        <p>Search for music and start building your collection.</p>
        ${playlistId ? `<button class="primary-btn" data-action="page" data-page="search">Search & Add Songs</button>` : ""}
      </div>
    `;
  }

  return `
    <div class="track-list">
      ${songs.map(song => `
        <div class="track">
          <img src="${escapeHTML(song.thumbnail)}" alt="">
          <div class="track-info">
            <b>${escapeHTML(song.title)}</b>
            <p>${escapeHTML(song.artist)}</p>
          </div>

          <button data-action="play" data-id="${escapeHTML(song.id)}">▶</button>

          ${
            playlistId
            ? `<button data-action="remove"
                 data-id="${escapeHTML(song.id)}"
                 data-playlist="${escapeHTML(playlistId)}">✕</button>`
            : (() => {
                const isLiked = liked.some(item => item.id === song.id);
                return `<button data-action="like"
                 data-id="${escapeHTML(song.id)}"
                 aria-label="${isLiked ? "Unlike" : "Like"} ${escapeHTML(song.title)}"
                 title="${isLiked ? "Remove from liked songs" : "Add to liked songs"}">${isLiked ? "♥" : "♡"}</button>`;
              })()
          }
        </div>
      `).join("")}
    </div>
  `;
}

// 8. HOME PAGE

function homePage() {
  const suggestions = [...recent, ...liked].filter(
    (song, index, songs) =>
      song && song.id && songs.findIndex(item => item.id === song.id) === index
  ).slice(0, 8);

  return `
    <section class="hero">
      <div>
        <p class="eyebrow">YOUR MUSIC. YOUR WORLD.</p>
        <h1>Music for every mood.</h1>
        <p>Discover the songs you love, all in one place.</p>
        <button class="primary-btn" data-action="browse">
          Explore Music →
        </button>
      </div>
    </section>

    <section class="section">
      <div class="section-header">
        <div>
          <h2>Picked for you</h2>
          <p class="section-subtitle">Based on your recent plays and liked songs.</p>
        </div>
      </div>

      ${
        suggestions.length
          ? `<div class="cards">${suggestions.map(card).join("")}</div>`
          : `<div class="empty">
              <h3>Your music picks will appear here</h3>
              <p>Search for music and like or play songs to get personalized picks.</p>
              <button class="primary-btn" data-action="page" data-page="search">Search Music</button>
            </div>`
      }
    </section>

    <section class="section">
      <div class="section-header">
        <div>
          <h2>Your Collection</h2>
          <p class="section-subtitle">Your personal music library.</p>
        </div>
      </div>
      <div class="genre-grid">
        <button class="genre" data-action="page" data-page="liked">
          ♡ Liked Songs
        </button>
        <button class="genre" data-action="page" data-page="playlists">
          ▤ Playlists
        </button>
      </div>
    </section>

    <footer class="frontend-legal">
      <div>
        <p class="eyebrow">SONORA</p>
        <p>Your music. Your world.</p>
      </div>
      <nav aria-label="SONORA information">
        <a href="/about">About Us</a>
        <a href="/privacy">Privacy Policy</a>
        <a href="/contact">Contact Us</a>
      </nav>
    </footer>
  `;
}

// 9. BROWSE PAGE

function browsePage() {
  return `
    <h1 class="page-title">Browse Music</h1>
    <p class="muted">Explore music from around the world.</p>

    <div class="genre-grid">
      ${[
        "Hindi Songs",
        "Punjabi Songs",
        "Bollywood Hits",
        "English Pop",
        "Romantic Songs",
        "Arijit Singh",
        "AP Dhillon",
        "Diljit Dosanjh"
      ].map((genre, i) => `
        <button class="genre"
          data-action="genre"
          data-query="${genre}">
          ${genre} →
        </button>
      `).join("")}
    </div>
  `;
}

// 10. MAIN PAGE RENDERING

function renderPage() {
  const content = document.getElementById("content");

  switch(currentPage) {
    case "home":
      content.innerHTML = homePage();
      break;

    case "browse":
      content.innerHTML = browsePage();
      break;

    case "liked":
      content.innerHTML = `
        <h1 class="page-title">Liked Songs ♡</h1>
        <p class="muted">Your favourite music.</p>
        ${trackList(liked)}
      `;
      break;

    case "recent":
      content.innerHTML = `
        <h1 class="page-title">Recently Played</h1>
        <p class="muted">Your listening history.</p>
        ${recent.length
          ? `<button class="primary-btn" data-action="playrecent">▶ Play All</button><br><br>`
          : ""}
        ${trackList(recent)}
      `;
      break;

    case "playlists":
      content.innerHTML = `
        <h1 class="page-title">Your Playlists</h1>
        <p class="muted">Create your own music collections.</p>

        <button class="primary-btn"
          data-action="createplaylist">+ New Playlist</button>

        <br><br>

        ${playlists.map(playlist => `
          <section class="section playlist-box">
            <div class="section-header">
              <h2>${escapeHTML(playlist.name)}</h2>
              <div class="playlist-actions">
                <button class="small-btn"
                  data-action="openplaylist"
                  data-id="${escapeHTML(playlist.id)}">Open</button>
                <button class="small-btn"
                  data-action="deleteplaylist"
                  data-id="${escapeHTML(playlist.id)}">
                  Delete
                </button>
              </div>
            </div>
            ${trackList(playlist.songs, playlist.id)}
          </section>
        `).join("")}

        ${playlists.length ? "" : `
          <div class="empty">
            <h3>No playlists created</h3>
            <p>Start by creating your first playlist.</p>
          </div>
        `}
      `;
      break;

    case "search":
      renderSearchResults(currentSearchQuery);
      break;
  }
}

// 12. ALL BUTTON ACTIONS

document.addEventListener("click", event => {
  if (!event.target.closest(".user-menu")) {
    document.getElementById("userDropdown").hidden = true;
    document.getElementById("userAvatarButton").setAttribute("aria-expanded", "false");
  }

  const button = event.target.closest("[data-action]");
  if (!button) return;

  const action = button.dataset.action;
  const id = button.dataset.id;

  switch(action) {
    case "toggle-sidebar": {
      const collapsed = document.getElementById("appShell")
        .classList.toggle("sidebar-collapsed");
      button.setAttribute("aria-expanded", String(!collapsed));
      button.setAttribute(
        "aria-label",
        collapsed ? "Expand navigation" : "Collapse navigation"
      );
      break;
    }

    case "toggle-user-menu": {
      const dropdown = document.getElementById("userDropdown");
      dropdown.hidden = !dropdown.hidden;
      button.setAttribute("aria-expanded", String(!dropdown.hidden));
      break;
    }

    case "play":
      playSong(id);
      break;

    case "like":
      toggleLike(id);
      break;

    case "like-current":
      if (currentSong) toggleLike(currentSong.id);
      break;

    case "add":
      addToPlaylist(id);
      break;

    case "add-current":
      if (currentSong) addToPlaylist(currentSong.id);
      break;

    case "browse":
      navigate("browse");
      break;

    case "page":
      navigate(button.dataset.page);
      break;

    case "genre":
      searchMusic(button.dataset.query);
      break;

    case "createplaylist":
      createPlaylist();
      break;

    case "openplaylist":
      openPlaylist(id);
      break;

    case "backplaylists":
      currentPlaylist = null;
      navigate("playlists");
      break;

    case "playplaylist":
      playPlaylist(id);
      break;

    case "playrecent":
      playSongList(recent);
      break;

    case "deleteplaylist":
      deletePlaylist(id);
      break;

    case "remove":
      removeFromPlaylist(button.dataset.playlist, id);
      break;

  }
});

document.addEventListener("submit", event => {
  if (event.target.id !== "searchPageForm") return;
  event.preventDefault();
  searchMusic(document.getElementById("searchPageInput").value);
});

async function apiRequest(url, options = {}) {
  const method = options.method || "GET";
  const headers = {};

  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (method !== "GET") {
    if (!csrfToken) await refreshCsrfToken();
    headers["X-CSRF-Token"] = csrfToken;
  }

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: options.body === undefined
        ? undefined
        : JSON.stringify(options.body),
      credentials: "same-origin"
    });
  } catch {
    throw new Error("Cannot reach SONORA. Start the backend and open http://localhost:3000.");
  }

  if (response.status === 204) return null;

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("The server returned an invalid response.");
  }

  if (!response.ok) {
    throw new Error(data.error || "The request could not be completed.");
  }
  return data;
}

async function refreshCsrfToken() {
  let response;
  try {
    response = await fetch("/api/auth/csrf", {
      credentials: "same-origin"
    });
  } catch {
    throw new Error("Cannot reach SONORA. Start the backend and open http://localhost:3000.");
  }
  if (!response.ok) {
    throw new Error("Cannot reach SONORA. Start the backend and open http://localhost:3000.");
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("The server returned an invalid security token.");
  }
  if (!data.csrfToken) {
    throw new Error(data.error || "Could not start a secure session.");
  }
  csrfToken = data.csrfToken;
}

function getLibrarySnapshot() {
  return { liked, recent, playlists, featured };
}

function persistLibrary() {
  if (!currentUser) return Promise.resolve();

  const snapshot = getLibrarySnapshot();
  const request = librarySync.catch(() => {}).then(() =>
    apiRequest("/api/library", { method: "PUT", body: snapshot })
  );
  librarySync = request;
  return request.catch(error => {
    toast("Your library could not be saved: " + error.message);
    throw error;
  });
}

function saveLibraryLocally() {
  try {
    localStorage.setItem(STORAGE.liked, JSON.stringify(liked));
    localStorage.setItem(STORAGE.recent, JSON.stringify(recent));
    localStorage.setItem(STORAGE.playlists, JSON.stringify(playlists));
    localStorage.setItem(STORAGE.featured, JSON.stringify(featured));
  } catch {
    toast("Your browser could not save a local library copy.");
  }
}

async function startAuthenticatedSession(user) {
  const result = await apiRequest("/api/library");
  if (result.library) {
    liked = Array.isArray(result.library.liked) ? result.library.liked : [];
    recent = Array.isArray(result.library.recent) ? result.library.recent : [];
    playlists = Array.isArray(result.library.playlists)
      ? result.library.playlists
      : [];
    featured = Array.isArray(result.library.featured) && result.library.featured.length
      ? result.library.featured
      : ["Hindi Hits", "Punjabi Hits", "English Pop", "Bollywood Romantic"];
  }

  currentUser = user;
  saveLibraryLocally();

  document.getElementById("authShell").hidden = true;
  document.getElementById("appShell").hidden = false;
  document.getElementById("musicPlayer").hidden = false;
  document.getElementById("accountName").textContent = user.displayName;
  document.getElementById("menuAccountName").textContent = user.displayName;
  const initial = user.displayName.trim().charAt(0).toUpperCase() || "S";
  document.getElementById("userAvatarButton").textContent = initial;
  document.getElementById("profileAvatar").textContent = initial;
  renderPage();
  initializeYouTubePlayer();

  if (!result.library) {
    persistLibrary().catch(() => {});
  }
}

function showAuth(mode = "login", message = "") {
  const isRegister = mode === "register";
  document.querySelectorAll("[data-password-toggle]").forEach(button => {
    const input = document.getElementById(button.dataset.passwordToggle);
    if (input) input.type = "password";
    button.textContent = "Show";
    button.setAttribute("aria-label", "Show password");
    button.setAttribute("aria-pressed", "false");
  });
  document.getElementById("authTitle").textContent = isRegister
    ? "Create your account"
    : "Welcome back";
  document.getElementById("authDescription").textContent = isRegister
    ? "Sign up to save your music across devices."
    : "Sign in to continue to your music.";
  document.getElementById("loginForm").hidden = isRegister;
  document.getElementById("registerForm").hidden = !isRegister;

  const messageElement = document.getElementById("authMessage");
  messageElement.textContent = message;
  messageElement.hidden = !message;
  document.getElementById("retryBackendButton").hidden = true;
  document.getElementById("authShell").hidden = false;
  document.getElementById("appShell").hidden = true;
  document.getElementById("musicPlayer").hidden = true;
  document.getElementById("lyricsPanel").hidden = true;
  document.getElementById("fullPlayerModal").hidden = true;
  document.getElementById("openFullPlayerButton").setAttribute("aria-expanded", "false");
  document.body.classList.remove("full-player-open");
  ["lyricsButton", "fullPlayerLyricsButton"].forEach(id => {
    document.getElementById(id).setAttribute("aria-expanded", "false");
  });
  lyricsRequestId += 1;
  lyricsRequestSongId = "";
}

function showAuthError(error) {
  const message = error && error.message
    ? error.message
    : "Something went wrong. Please try again.";
  const activeMode = document.getElementById("registerForm").hidden
    ? "login"
    : "register";
  const messageElement = document.getElementById("authMessage");
  messageElement.textContent = message;
  messageElement.hidden = false;
  document.getElementById("authTitle").textContent = activeMode === "register"
    ? "Create your account"
    : "Welcome back";
}

document.querySelectorAll("[data-auth-mode]").forEach(button => {
  button.addEventListener("click", () => showAuth(button.dataset.authMode));
});

document.querySelectorAll("[data-password-toggle]").forEach(button => {
  button.addEventListener("click", () => {
    const input = document.getElementById(button.dataset.passwordToggle);
    if (!input) return;
    const isVisible = input.type === "text";
    input.type = isVisible ? "password" : "text";
    button.textContent = isVisible ? "Show" : "Hide";
    button.setAttribute("aria-label", isVisible ? "Show password" : "Hide password");
    button.setAttribute("aria-pressed", String(!isVisible));
  });
});

async function submitAuthForm(form, mode) {
  const submitButton = form.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  document.getElementById("authMessage").hidden = true;

  const formData = new FormData(form);
  const body = {
    email: String(formData.get("email") || "").trim(),
    password: String(formData.get("password") || "")
  };
  if (mode === "register") {
    body.displayName = String(formData.get("displayName") || "").trim();
  }

  try {
    const result = await apiRequest("/api/auth/" + mode, {
      method: "POST",
      body
    });
    csrfToken = result.csrfToken;
    await startAuthenticatedSession(result.user);
    form.reset();
  } catch (error) {
    showAuthError(error);
  } finally {
    submitButton.disabled = false;
  }
}

document.getElementById("loginForm").addEventListener("submit", event => {
  event.preventDefault();
  submitAuthForm(event.currentTarget, "login");
});

document.getElementById("registerForm").addEventListener("submit", event => {
  event.preventDefault();
  submitAuthForm(event.currentTarget, "register");
});

document.getElementById("logoutButton").addEventListener("click", async () => {
  const button = document.getElementById("logoutButton");
  button.disabled = true;
  try {
    await librarySync.catch(() => {});
    await apiRequest("/api/auth/logout", { method: "POST" });
    currentUser = null;
    csrfToken = "";
    clearInterval(crossfadeTimer);
    crossfadeTimer = null;
    clearTimeout(crossfadeStartTimer);
    crossfadeStartTimer = null;
    pendingCrossfade = null;
    if (playerReady) {
      players.forEach(ytPlayer => {
        ytPlayer.stopVideo();
        ytPlayer.setVolume(0);
      });
    }
    currentSong = null;
    currentResults = [];
    currentSearchQuery = "";
    currentPage = "home";
    liked = [];
    recent = [];
    playlists = [];
    featured = ["Hindi Hits", "Punjabi Hits", "English Pop", "Bollywood Romantic"];
    try {
      Object.values(STORAGE).forEach(key => localStorage.removeItem(key));
    } catch {
      toast("Could not clear this device's library cache.");
    }
    showAuth("login");
  } catch (error) {
    toast("Could not sign out: " + error.message);
  } finally {
    button.disabled = false;
  }
});

async function initializeAuthentication() {
  const retryButton = document.getElementById("retryBackendButton");
  retryButton.hidden = true;
  try {
    await refreshCsrfToken();
    const result = await apiRequest("/api/auth/me");
    if (result.user) {
      await startAuthenticatedSession(result.user);
    } else {
      showAuth("login");
    }
  } catch (error) {
    const message = window.location.protocol === "file:"
      ? "This page was opened directly from a file. Start the backend, then open http://localhost:3000."
      : "No SONORA backend is responding at localhost:3000. Run npm install and npm start from the project folder.";
    showAuth(
      "login",
      message
    );
    retryButton.hidden = false;
  }
}

document.getElementById("retryBackendButton").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  await initializeAuthentication();
  button.disabled = false;
});

initializeAuthentication();

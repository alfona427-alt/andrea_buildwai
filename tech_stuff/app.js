const REFRESH_SECONDS = 60;

let timerId = null;
let lastFetchTime = null;

const storiesEl = document.getElementById("stories");
const updatedEl = document.getElementById("updated");
const errorEl = document.getElementById("error");

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.classList.remove("hidden");
}

function hideError() {
  errorEl.classList.add("hidden");
}

function timeAgo(seconds) {
  if (seconds < 60) return `${seconds} seconds ago`;
  const mins = Math.floor(seconds / 60);
  return `${mins} minute${mins === 1 ? "" : "s"} ago`;
}

function updateUpdatedLabel() {
  if (!lastFetchTime) return;
  const secs = Math.floor((Date.now() - lastFetchTime) / 1000);
  updatedEl.textContent = `Updated ${timeAgo(secs)}`;
}

function renderStories(stories) {
  const mostComments = Math.max(...stories.map(s => s.comments));

  storiesEl.innerHTML = stories.map((s, i) => {
    const isMost = s.comments === mostComments;
    return `
      <div class="story">
        <div class="rank">${i + 1}</div>
        <div class="story-body">
          <a class="story-title" href="${s.url}" target="_blank" rel="noopener">
            ${s.title}
          </a>
          <div class="meta">
            <span class="pill">▲ ${s.points} points</span>
            <span class="pill ${isMost ? "most" : ""}">💬 ${s.comments} comments</span>
            <span class="pill">${s.postedAgo}</span>
          </div>
        </div>
      </div>
    `;
  }).join("");
}
function renderWeather(weather) {
  document.getElementById("weather-widget").classList.remove("hidden");
  document.getElementById("weather-temp").textContent = weather.temp;
  document.getElementById("weather-humid").textContent = weather.humidity;
  document.getElementById("weather-wind").textContent = weather.wind;
}

async function fetchStories() {
  try {
    const res = await fetch(FUNCTION_URL);
    if (!res.ok) throw new Error("Bad response");
    const data = await res.json();
    if (data.error) throw new Error(data.error);

    hideError();
    renderStories(data.stories);
    renderWeather(data.weather);
    lastFetchTime = Date.now();
    updateUpdatedLabel();
  } catch (err) {
    showError("Can't reach Hacker News right now — retrying in 60 seconds.");
  }
}

function startTimer() {
  if (timerId) return;
  timerId = setInterval(() => {
    fetchStories();
  }, REFRESH_SECONDS * 1000);
}

function stopTimer() {
  clearInterval(timerId);
  timerId = null;
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopTimer();
  } else {
    fetchStories();
    startTimer();
  }
});

// Tick the "Updated X ago" label every second without asking the API
setInterval(updateUpdatedLabel, 1000);

// Start
fetchStories();
startTimer();

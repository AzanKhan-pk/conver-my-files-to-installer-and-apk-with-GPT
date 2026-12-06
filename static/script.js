// The native Qt desktop build uses a lighter rendering profile for older PCs.
if (new URLSearchParams(window.location.search).has("desktop")) {
  document.documentElement.classList.add("savevido-desktop");
}

const $ = (selector) => document.querySelector(selector);

const urlInput = $("#url");
const fetchButton = $("#fetchBtn");
const statusBox = $("#status");
const resultBox = $("#result");
const useBrowserSession = $("#useBrowserSession");
const browserChoice = $("#browserChoice");
const browserProfile = $("#browserProfile");
const browserChoiceWrap = $("#browserChoiceWrap");
const browserProfileWrap = $("#browserProfileWrap");
const accountLink = $("#accountLink");
if (accountLink && new URLSearchParams(window.location.search).has("desktop")) {
  accountLink.addEventListener("click", (event) => { event.preventDefault(); window.location.href = "savevido://account"; });
}

let selectedMode = "video";
let selectedQuality = "720p";
let currentVideo = null;
let currentImages = null;
let currentImagePlatform = "";

const BROWSER_SESSION_PREF_KEY = "savevidoUseBrowserSession";

function syncBrowserSessionControls() {
  const enabled = Boolean(useBrowserSession?.checked);
  if (browserChoiceWrap) browserChoiceWrap.hidden = !enabled;
  if (browserProfileWrap) browserProfileWrap.hidden = !enabled;
}

// Restore only a choice the user explicitly made earlier. New installs remain
// opt-in: browser login cookies are sensitive account credentials.
try {
  if (useBrowserSession && localStorage.getItem(BROWSER_SESSION_PREF_KEY) === "true") {
    useBrowserSession.checked = true;
  }
} catch (_) {
  // Continue with the safe default (cookies disabled) if storage is unavailable.
}
syncBrowserSessionControls();

function getImageSessionOptions() {
  return {
    use_browser_session: Boolean(useBrowserSession?.checked),
    browser: browserChoice?.value || "chrome",
    browser_profile: browserProfile?.value?.trim() || ""
  };
}

useBrowserSession?.addEventListener("change", () => {
  const enabled = Boolean(useBrowserSession.checked);
  try {
    localStorage.setItem(BROWSER_SESSION_PREF_KEY, enabled ? "true" : "false");
  } catch (_) {
    // The current checkbox choice still applies for this session.
  }
  syncBrowserSessionControls();
  if (enabled) {
    setStatus(
      "Your selected browser session is enabled for supported requests. Cookies stay on this device and are not uploaded. Only use your own authorized account.",
      "success"
    );
  }
});

function setStatus(message, type = "") {
  statusBox.textContent = message;
  statusBox.className = `status ${type}`.trim();
}

function setButtonLoading(button, loading, loadingText, normalText) {
  button.disabled = loading;
  button.textContent = loading ? loadingText : normalText;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "'": "&#39;",
      '"': "&quot;"
    };

    return entities[character];
  });
}

function updateQualityLabel() {
  const qualityLabel = $("#qualityLabel");

  if (selectedMode === "audio") {
    qualityLabel.textContent = "192 kbps high quality";
    return;
  }

  qualityLabel.textContent =
    selectedQuality === "720p"
      ? "720p recommended"
      : selectedQuality;
}

function renderImageResult(images) {
  currentImages = images;
  currentVideo = null;

  const thumbnails = images.map((image) => `
    <figure class="image-gallery-item">
      <label class="image-select-label">
        <input
          class="image-select-checkbox"
          type="checkbox"
          data-image-id="${Number(image.id)}"
          checked
          aria-label="Select image ${Number(image.id)}"
        >
        <span>Select</span>
      </label>
      <img
        src="${escapeHtml(image.url)}"
        alt="Album image ${Number(image.id)}"
        loading="lazy"
      >
      <figcaption>Image ${Number(image.id)}</figcaption>
    </figure>
  `).join("");

  resultBox.innerHTML = `
    <div class="image-gallery-result">
      <div class="image-gallery-heading">
        <div>
          <h3>${escapeHtml(currentImagePlatform || "Social media")} image gallery</h3>
          <p>${images.length} images found</p>
        </div>
        <span class="image-gallery-count">${images.length}</span>
      </div>
      <div class="image-gallery-selection">
        <label>
          <input id="selectAllImages" type="checkbox" checked>
          Select all
        </label>
        <span id="selectedImageCount">${images.length} selected</span>
      </div>
      <div class="image-gallery-grid">${thumbnails}</div>
      <button id="downloadSelectedImagesBtn" type="button">
        Download selected images (ZIP) ↗
      </button>
    </div>
  `;

  resultBox.hidden = false;

  const selectedImageIds = new Set(images.map((image) => Number(image.id)));
  const checkboxes = Array.from(
    resultBox.querySelectorAll(".image-select-checkbox")
  );
  const selectAll = $("#selectAllImages");
  const downloadButton = $("#downloadSelectedImagesBtn");

  const updateSelection = () => {
    const selectedCount = checkboxes.filter((checkbox) => checkbox.checked).length;
    selectedImageIds.clear();
    checkboxes.forEach((checkbox) => {
      if (checkbox.checked) selectedImageIds.add(Number(checkbox.dataset.imageId));
    });
    selectAll.checked = selectedCount === checkboxes.length;
    selectAll.indeterminate = selectedCount > 0 && selectedCount < checkboxes.length;
    $("#selectedImageCount").textContent = `${selectedCount} selected`;
    downloadButton.disabled = selectedCount === 0;
    downloadButton.textContent = selectedCount
      ? `Download selected images (${selectedCount}) ZIP ↗`
      : "Select images to download";
  };

  checkboxes.forEach((checkbox) => {
    checkbox.addEventListener("change", updateSelection);
  });

  selectAll.addEventListener("change", () => {
    checkboxes.forEach((checkbox) => {
      checkbox.checked = selectAll.checked;
    });
    updateSelection();
  });

  downloadButton.addEventListener("click", downloadSelectedImages);
  updateSelection();
}

async function downloadSelectedImages() {
  const selectedIds = Array.from(
    resultBox.querySelectorAll(".image-select-checkbox:checked")
  ).map((checkbox) => Number(checkbox.dataset.imageId));

  if (!selectedIds.length) {
    setStatus("Select at least one image first.", "error");
    return;
  }

  const button = $("#downloadSelectedImagesBtn");
  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = "Preparing ZIP...";

  try {
    const response = await fetch("/api/images/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: urlInput.value.trim(),
        image_ids: selectedIds,
        ...getImageSessionOptions()
      })
    });

    if (!response.ok) {
      let message = "Could not download the selected images.";
      try {
        const data = await response.json();
        message = data.error || message;
      } catch (_) {}
      throw new Error(message);
    }

    const blob = await response.blob();
    if (!blob.size) throw new Error("The ZIP file is empty.");

    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = `${(currentImagePlatform || "social").toLowerCase().replace(/[^a-z0-9]+/g, "-")}-images.zip`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);

    setStatus(`${selectedIds.length} images downloaded as a ZIP file.`, "success");
  } catch (error) {
    showErrorWithFeedback(error.message || "Image download failed.", urlInput?.value || "");
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

function renderVideoResult(video) {
  const thumbnail = video.thumbnail
    ? `<img src="${escapeHtml(video.thumbnail)}" alt="Video thumbnail">`
    : `<div class="result-placeholder">AVD</div>`;

  resultBox.innerHTML = `
    ${thumbnail}
    <div>
      <h3>${escapeHtml(video.title)}</h3>
      <p>
        ${escapeHtml(video.creator)}
        · ${escapeHtml(video.duration)}
        · ${escapeHtml(video.views)} views
      </p>
      <p>${escapeHtml(video.platform)}</p>
      <button id="downloadBtn" type="button">
        Download ${selectedMode === "audio" ? "MP3" : "Video"} ↗
      </button>
    </div>
  `;

  resultBox.hidden = false;

  const downloadButton = $("#downloadBtn");

  if (downloadButton) {
    downloadButton.addEventListener("click", downloadMedia);
  }
}

document.querySelectorAll(".mode").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll(".mode").forEach((item) => {
      item.classList.remove("active");
    });

    button.classList.add("active");
    selectedMode = button.dataset.mode;
    updateQualityLabel();

    if (currentVideo && !resultBox.hidden) {
      renderVideoResult(currentVideo);
    }
  });
});

document.querySelectorAll(".quality-grid button").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll(".quality-grid button").forEach((item) => {
      item.classList.remove("selected");
    });

    button.classList.add("selected");
    selectedQuality = button.dataset.quality;
    updateQualityLabel();
  });
});

let fetchInProgress = false;

fetchButton.addEventListener("click", async () => {
  // Guard against rapid clicks/Enter plus click dispatch starting duplicate
  // metadata requests while the first Fetch is still running.
  if (fetchInProgress) return;
  const url = urlInput.value.trim();

  if (!url) {
    setStatus("Paste a public video URL first.", "error");
    urlInput.focus();
    return;
  }

  fetchInProgress = true;
  setButtonLoading(
    fetchButton,
    true,
    "Reading...",
    "Fetch media ↗"
  );

  setStatus("Reading public media details...");
  resultBox.hidden = true;
  currentVideo = null;
  currentImages = null;

  try {
    const isImageCandidate = (() => {
      try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
        const path = parsed.pathname.toLowerCase();
        const isHostOrSubdomain = (domain) =>
          host === domain || host.endsWith("." + domain);

        // Only call gallery-dl for links likely to contain an image gallery.
        // Normal video links go directly to yt-dlp, avoiding a second slow request.
        const isDirectImage = /\.(jpe?g|png|webp|gif|avif)$/i.test(path);
        const isPinterestPin = isHostOrSubdomain("pinterest.com")
          || isHostOrSubdomain("pin.it");
        const isInstagramPost = isHostOrSubdomain("instagram.com")
          && /^\/p\//.test(path);
        const isFacebookPhotoPost = (
          isHostOrSubdomain("facebook.com") || isHostOrSubdomain("fb.com")
        ) && (/^\/(photo|photos)\//.test(path)
          || /^\/share\/p\//.test(path));
        const isTikTokPhotoPost = isHostOrSubdomain("tiktok.com")
          && /^\/photo\//.test(path);

        return isDirectImage || isPinterestPin || isInstagramPost
          || isFacebookPhotoPost || isTikTokPhotoPost;
      } catch (_) {
        return false;
      }
    })();

    let imageData = null;
    let imageExtractionError = "";

    if (isImageCandidate) {
      try {
        const imageResponse = await fetch("/api/images/info", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, ...getImageSessionOptions() })
        });
        const candidate = await imageResponse.json();

        if (imageResponse.ok && candidate.ok
            && Array.isArray(candidate.images) && candidate.images.length) {
          imageData = candidate;
        } else {
          imageExtractionError = candidate.error || "No images were returned for this post.";
        }
      } catch (error) {
        imageExtractionError = error.message || "Image extraction request failed.";
      }
    }

    if (imageData) {
      currentImagePlatform = imageData.platform || "Social media";
      renderImageResult(imageData.images);
      setStatus(
        `${currentImagePlatform} image gallery found: ${imageData.count || imageData.images.length} images.`,
        "success"
      );
    } else {
      const isFacebookPhotoPost = (() => {
        try {
          const parsed = new URL(url);
          const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
          const path = parsed.pathname.toLowerCase();
          return (
            (host === "facebook.com" || host.endsWith(".facebook.com") || host === "fb.com")
            && (path.startsWith("/share/p/") || path.startsWith("/photo/") || path.startsWith("/photos/") || path.startsWith("/posts/"))
          );
        } catch (_) {
          return false;
        }
      })();

      // These post URL types are image-first. Do not invoke yt-dlp as a
      // fallback when image extraction fails: it only adds another long
      // network request and produces a misleading video-format error.
      const socialPostKind = (() => {
        try {
          const parsed = new URL(url);
          const host = parsed.hostname.toLowerCase();
          const path = parsed.pathname.toLowerCase();
          const isFacebook = host === "facebook.com" || host === "www.facebook.com"
            || host.endsWith(".facebook.com") || host === "fb.com" || host === "fb.watch";
          const isInstagram = host === "instagram.com" || host === "www.instagram.com";
          if (isFacebook && (
            path.startsWith("/share/p/") || path.startsWith("/photo/")
            || path.startsWith("/photos/") || path.startsWith("/posts/")
          )) return "Facebook";
          if (isInstagram && path.startsWith("/p/")) return "Instagram";
          return "";
        } catch (_) {
          return "";
        }
      })();

      if (socialPostKind) {
        const reason = imageExtractionError || "The image extractor did not return a usable gallery.";
        throw new Error(
          socialPostKind + " image extraction: " + reason +
          " Video fallback was skipped to avoid a second slow request. The post may require authorized access, or the platform may not expose its images to the extractor."
        );
      }

      const response = await fetch("/api/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, ...getImageSessionOptions() })
      });
      const data = await response.json();

      if (!response.ok || !data.ok) {
        const videoError = data.error || "Could not read this link.";
        if (isImageCandidate && imageExtractionError) {
          throw new Error(`Image extraction: ${imageExtractionError} Video fallback: ${videoError}`);
        }
        throw new Error(videoError);
      }

      currentVideo = data.video;
      renderVideoResult(currentVideo);
      setStatus(`${currentVideo.platform} media found.`, "success");
    }
  } catch (error) {
    await refreshLocationForDownloadOutcome();
    resultBox.hidden = true;
    const message = error.message || "Something went wrong.";
    const needsLogin = /login|log in|sign.?in|authentication|cookies required|private video|not authorized/i.test(message);
    showErrorWithFeedback(
      needsLogin && !useBrowserSession?.checked
        ? message + " If this is your own account, open More Options, enable Use my browser session, and choose your browser. SaveVido reads the selected profile locally only after you opt in."
        : message,
      url
    );
  } finally {
    fetchInProgress = false;
    setButtonLoading(
      fetchButton,
      false,
      "Reading...",
      "Fetch media ↗"
    );
  }
});

async function downloadMedia() {
  if (!currentVideo) {
    setStatus("Fetch the media details before downloading.", "error");
    return;
  }

  const downloadButton = $("#downloadBtn");
  const media = {
    url: currentVideo.url,
    title: currentVideo.title || "video",
    mode: selectedMode,
    quality: selectedQuality
  };

  setButtonLoading(downloadButton, true, "Starting...", `Download ${media.mode === "audio" ? "MP3" : "Video"} ↗`);

  try {
    const response = await fetch("/api/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: media.url, title: media.title, mode: media.mode, quality: media.quality, ...getImageSessionOptions() })
    });
    const data = await response.json();
    if (!response.ok || !data.ok || !data.job_id) {
      throw new Error(data.error || "Could not start the download.");
    }

    const panel = createDownloadPanel(data.job_id, media.title);
    panel.dataset.sourceUrl = media.url;
    setStatus("Download started. You can start another download while this one runs.", "success");
    monitorDownload(data.job_id, panel, media).catch(error => {
      console.error("Download monitor error:", error);
      setDownloadProgressMessage(panel, error.message || "Download failed.", true);
      disableDownloadControls(panel);
    });
  } catch (error) {
    await refreshLocationForDownloadOutcome();
    console.error("Download start error:", error);
    const message = error.message || "Download failed.";
    const needsLogin = /login|log in|sign.?in|authentication|cookies required|private video|not authorized/i.test(message);
    showErrorWithFeedback(
      needsLogin && !useBrowserSession?.checked
        ? message + " If this is your own account, open More Options, enable Use my browser session, and choose your browser. SaveVido reads the selected profile locally only after you opt in."
        : message,
      media.url
    );
  } finally {
    setButtonLoading(downloadButton, false, "Starting...", `Download ${media.mode === "audio" ? "MP3" : "MP4"} ↗`);
  }
}

function formatEta(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return "ETA —";
  let value = Math.max(0, Math.floor(Number(seconds)));
  const hours = Math.floor(value / 3600); value %= 3600;
  const minutes = Math.floor(value / 60); const secs = value % 60;
  return hours ? `ETA ${hours}h ${minutes}m` : minutes ? `ETA ${minutes}m ${secs}s` : `ETA ${secs}s`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, index);
  return index === 0 ? `${Math.round(value)} ${units[index]}` : `${value.toFixed(2)} ${units[index]}`;
}

function createDownloadPanel(jobId, title) {
  const activityList = $("#downloadActivityList");
  const existingPanel = activityList?.querySelector(`.download-progress-panel[data-job-id="${CSS.escape(jobId)}"]`);
  if (existingPanel) {
    const existingTitle = existingPanel.querySelector(".download-progress-title");
    if (existingTitle && title) existingTitle.textContent = title;
    showRunningControls(existingPanel);
    return existingPanel;
  }

  const panel = document.createElement("div");
  panel.className = "download-progress-panel";
  panel.dataset.jobId = jobId;
  panel.innerHTML = `
    <div class="download-progress-header">
      <strong class="download-progress-title">${escapeHtml(title || "Downloading...")}</strong>
      <span class="download-progress-head-actions">
        <span data-role="percent">0%</span>
        <button data-action="dismiss" type="button" aria-label="Remove progress panel" title="Remove this panel (keeps History)" aria-label="Dismiss completed download">×</button>
      </span>
    </div>
    <div class="download-progress-bar"><div data-role="fill" class="download-progress-fill" style="width:0%"></div></div>
    <div class="download-progress-info">
      <span data-role="size">0 B / 0 B</span>
      <span data-role="speed">0 B/s</span>
      <span data-role="eta">ETA —</span>
    </div>
    <div class="download-progress-actions">
      <button data-action="pause" type="button">⏸ Pause</button>
      <button data-action="resume" type="button" hidden>▶ Resume</button>
      <button data-action="cancel" type="button">✕ Cancel</button>
    </div>
    <div data-role="message" class="download-progress-message">Preparing download...</div>
  `;

  (activityList || $("#downloadBtn").parentElement).appendChild(panel);

  panel.querySelector('[data-action="pause"]').addEventListener("click", () =>
    controlDownload(panel, jobId, "pause"));
  panel.querySelector('[data-action="resume"]').addEventListener("click", () =>
    controlDownload(panel, jobId, "resume"));
  panel.querySelector('[data-action="cancel"]').addEventListener("click", () =>
    controlDownload(panel, jobId, "cancel"));
  panel.querySelector('[data-action="dismiss"]').addEventListener("click", () => panel.remove());
  return panel;
}

async function controlDownload(panel, jobId, action) {
  try {
    const response = await fetch(`/api/download/${encodeURIComponent(jobId)}/${action}`, { method: "POST" });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || `Could not ${action} download.`);
    if (action === "pause" || action === "cancel") showPausedControls(panel);
    if (action === "resume") showRunningControls(panel);
    if (action === "cancel") {
      setDownloadProgressMessage(panel, "Download cancelled.", true);
      disableDownloadControls(panel);
    }
  } catch (error) {
    setDownloadProgressMessage(panel, error.message, true);
  }
}

async function refreshLocationForDownloadOutcome() {
  if (!new URLSearchParams(window.location.search).has("desktop")) return;
  if (localStorage.getItem("savevido_activity_sharing_enabled_v1") !== "true") return;
  try {
    const consent = await fetch("/api/location-consent", { cache: "no-store" }).then(r => r.ok ? r.json() : Promise.reject(new Error("Location consent unavailable")));
    if (consent.decision !== "allowed" || !navigator.geolocation) return;
    const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: false, timeout: 7000, maximumAge: 0
    }));
    const data = { latitude: position.coords.latitude, longitude: position.coords.longitude, location_accuracy_m: position.coords.accuracy };
    const response = await fetch("/api/location-capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
    if (!response.ok) throw new Error("Location could not be saved");
    const saved = await response.json(); data.captured_at = saved.captured_at || new Date().toISOString();
    sessionStorage.setItem(LOCATION_PENDING_KEY, JSON.stringify(data));
  } catch (_) {
    sessionStorage.removeItem(LOCATION_PENDING_KEY);
    fetch("/api/location-capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clear: true }) }).catch(() => {});
  }
}

async function monitorDownload(jobId, panel, media) {
  while (panel.isConnected) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    const response = await fetch(`/api/download/${encodeURIComponent(jobId)}/status`);
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "Could not read download status.");

    const job = data.job;
    const percent = Number(job.percent || 0);
    const downloaded = formatBytes(job.downloaded_bytes || 0);
    const total = formatBytes(job.total_bytes || 0);
    const speed = formatBytes(job.speed || 0);
    updateDownloadProgress(panel, percent, downloaded, total, speed, job.eta);
    updateDownloadNotification(job);

    if (["starting", "preparing"].includes(job.status)) {
      setDownloadProgressMessage(panel, "Preparing download...");
      showRunningControls(panel);
    } else if (job.status === "downloading" || job.status === "processing") {
      setDownloadProgressMessage(panel, job.status === "processing" ? "Processing media..." : "Downloading...");
      showRunningControls(panel);
    } else if (job.status === "paused") {
      setDownloadProgressMessage(panel, "Download paused.");
      showPausedControls(panel);
    } else if (job.status === "network_error") {
      await refreshLocationForDownloadOutcome();
      setDownloadProgressMessage(panel, "Network issue. Waiting to reconnect...", true);
      showPausedControls(panel);
      await new Promise(resolve => setTimeout(resolve, 5000));
      await controlDownload(panel, jobId, "resume");
      continue;
    } else if (job.status === "cancelled") {
      await refreshLocationForDownloadOutcome();
      setDownloadProgressMessage(panel, "Download cancelled.", true);
      disableDownloadControls(panel);
      return;
    } else if (job.status === "error") {
      await refreshLocationForDownloadOutcome();
      throw new Error(job.error || "Download failed.");
    } else if (job.status === "completed") {
      await refreshLocationForDownloadOutcome();
      updateDownloadProgress(panel, 100, formatBytes(job.downloaded_bytes || 0), formatBytes(job.total_bytes || 0), "0 B");
      setDownloadProgressMessage(panel, "Download complete. Preparing file...");
      const isDesktopApp = new URLSearchParams(window.location.search).has("desktop");
      if (!isDesktopApp) {
        const fileResponse = await fetch(`/api/download/${encodeURIComponent(jobId)}/file`);
        if (!fileResponse.ok) {
          let message = "Could not retrieve the downloaded file.";
          try { const errorData = await fileResponse.json(); message = errorData.error || message; } catch (_) {}
          throw new Error(message);
        }
        const blob = await fileResponse.blob();
        if (!blob.size) throw new Error("Downloaded file is empty.");
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement("a");
        const safeName = (job.title || media.title || "video").replace(/[^\w\s.-]/g, "").trim().slice(0, 90) || "video";
        link.href = objectUrl;
        link.download = job.filename || `${safeName}.${media.mode === "audio" ? "mp3" : "mp4"}`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
      }
      // Completed jobs remain in History. Collapse the live panel to the
      // requested compact state: completion label plus the dismiss cross only.
      panel.classList.add("is-complete");
      const titleElement = panel.querySelector(".download-progress-title");
      if (titleElement) titleElement.textContent = "✓ Download completed";
      panel.querySelector(".download-progress-bar")?.setAttribute("hidden", "");
      panel.querySelector(".download-progress-info")?.setAttribute("hidden", "");
      panel.querySelector(".download-progress-actions")?.setAttribute("hidden", "");
      panel.querySelector('[data-role="percent"]')?.setAttribute("hidden", "");
      panel.querySelector('[data-role="message"]')?.setAttribute("hidden", "");
      disableDownloadControls(panel);
      await showCompletedNotification(job);
      await loadDownloadHistory();
      return;
    }
  }
}

function updateDownloadProgress(panel, percent, downloaded, total, speed, eta = null) {
  const percentElement = panel.querySelector('[data-role="percent"]');
  const fillElement = panel.querySelector('[data-role="fill"]');
  const sizeElement = panel.querySelector('[data-role="size"]');
  const speedElement = panel.querySelector('[data-role="speed"]');
  const etaElement = panel.querySelector('[data-role="eta"]');
  if (percentElement) percentElement.textContent = `${percent.toFixed(1)}%`;
  if (fillElement) fillElement.style.width = `${Math.min(percent, 100)}%`;
  if (sizeElement) sizeElement.textContent = `${downloaded} / ${total}`;
  if (speedElement) speedElement.textContent = `${speed}/s`;
  if (etaElement) etaElement.textContent = formatEta(eta);
}

function setDownloadProgressMessage(panel, message, error = false) {
  const element = panel.querySelector('[data-role="message"]');
  if (!element) return;
  element.textContent = message;
  element.classList.toggle("error", error);
  element.querySelector(".download-feedback-action")?.remove();
  if (error) {
    const action = document.createElement("button");
    action.type = "button";
    action.className = "support-contact-link download-feedback-action";
    action.textContent = "If you want help resolving this, submit this error in Feedback ↗";
    action.addEventListener("click", () => openFeedbackForm(message, panel.dataset.sourceUrl || ""));
    element.appendChild(document.createElement("br"));
    element.appendChild(action);
  }
}

function showRunningControls(panel) {
  const pause = panel.querySelector('[data-action="pause"]');
  const resume = panel.querySelector('[data-action="resume"]');
  if (pause) { pause.hidden = false; pause.disabled = false; }
  if (resume) { resume.hidden = true; resume.disabled = false; }
}

function showPausedControls(panel) {
  const pause = panel.querySelector('[data-action="pause"]');
  const resume = panel.querySelector('[data-action="resume"]');
  if (pause) pause.hidden = true;
  if (resume) { resume.hidden = false; resume.disabled = false; }
}

function disableDownloadControls(panel) {
  panel.querySelectorAll(".download-progress-actions button").forEach(button => { button.disabled = true; });
}

const feedbackEndpoint = "https://savevido-owner-dashboard.vercel.app/api/feedback";
const feedbackForm = $("#commentForm");
const feedbackStatus = $("#commentStatus");
const supportFeedbackButton = $("#supportFeedbackBtn");
const LOCATION_DECISION_KEY = "savevido_location_decision_v1";
const LOCATION_PENDING_KEY = "savevido_feedback_location_pending_v1";

function openFeedbackForm(errorMessage = "", sourceUrl = "") {
  const lines = [
    "Url: " + (sourceUrl || "Not provided"),
    "Site/App: SaveVido desktop app",
    "Error: " + (errorMessage || "Please describe the issue"),
    "",
    "Additional details:"
  ];
  const comment = $("#comment");
  if (comment) comment.value = lines.join("\n");
  const savedRegistration = getSavedRegistration();
  if (savedRegistration) {
    if ($("#name")) $("#name").value = savedRegistration.name || "";
    if ($("#feedbackEmail")) $("#feedbackEmail").value = savedRegistration.email || "";
    if ($("#feedbackWhatsapp")) $("#feedbackWhatsapp").value = savedRegistration.whatsapp || "";
  }
  feedbackForm?.scrollIntoView({ behavior: "smooth", block: "center" });
  comment?.focus();
  if (feedbackStatus) {
    feedbackStatus.textContent = "Review the error details, add your name and one contact method, then submit Feedback.";
    feedbackStatus.className = "status";
  }
}

function showErrorWithFeedback(error, sourceUrl = "") {
  let message = String(error || "An unknown error occurred.");
  if (navigator.onLine === false || /failed to fetch|networkerror|load failed/i.test(message)) {
    message = "Please connect to the internet and check your connection. If you are already online, the service may be temporarily unavailable. Original detail: " + message;
  }
  setStatus(message, "error");
  if (!statusBox) return;
  const action = document.createElement("button");
  action.type = "button";
  action.className = "support-contact-link";
  action.textContent = "If you want help resolving this, submit this error in Feedback ↗";
  action.addEventListener("click", () => openFeedbackForm(message, sourceUrl));
  statusBox.appendChild(document.createElement("br"));
  statusBox.appendChild(action);
}

supportFeedbackButton?.addEventListener("click", () => openFeedbackForm());
const registrationEndpoint = "https://savevido-owner-dashboard.vercel.app/api/register";
const exitLocationEndpoint = "https://savevido-owner-dashboard.vercel.app/api/exit-location";
const REGISTRATION_STORAGE_KEY = "savevido_registration_v1";
const registrationPrompt = $("#registrationPrompt"), registrationForm = $("#registrationForm"), registrationConfirm = $("#registrationConfirm"), registrationStatus = $("#registrationStatus");
function getSavedRegistration(){try{const v=JSON.parse(localStorage.getItem(REGISTRATION_STORAGE_KEY)||"null");return v&&typeof v==="object"?v:null;}catch(_){return null;}}
function setRegistrationStatus(message,error=false){if(!registrationStatus)return;registrationStatus.textContent=message||"";registrationStatus.className=error?"status error":"status";}
function closeRegistrationPrompt(){if(registrationPrompt)registrationPrompt.hidden=true;document.body.classList.remove("registration-open");}
function showRegistrationPrompt(edit=false){if(!registrationPrompt)return;registrationPrompt.hidden=false;document.body.classList.add("registration-open");if(registrationConfirm)registrationConfirm.hidden=edit;if(registrationForm)registrationForm.hidden=!edit;if(edit){const s=getSavedRegistration()||{};$("#registrationName").value=s.name||"";$("#registrationEmail").value=s.email||"";$("#registrationWhatsapp").value=s.whatsapp||"";$("#registrationEmailUpdates").checked=!!s.allowEmail;$("#registrationWhatsappUpdates").checked=!!s.allowWhatsapp;}setRegistrationStatus("");}
window.openSaveVidoRegistration=()=>showRegistrationPrompt(true);
$("#registrationCloseBtn")?.addEventListener("click",closeRegistrationPrompt);
async function initializeRegistrationPrompt(){
  if(!new URLSearchParams(window.location.search).has("desktop")) return;
  const params = new URLSearchParams(window.location.search);
  if(params.has("openRegistration")) { showRegistrationPrompt(true); return; }
  try {
    const response = await fetch("/api/registration-state", { cache: "no-store" });
    const data = await response.json();
    if(response.ok && data.ok && data.registration && data.registration.submitted_at) {
      const remoteSaved = data.registration;
      const saved = {
        name: remoteSaved.name || "",
        email: remoteSaved.email || "",
        whatsapp: remoteSaved.whatsapp || "",
        allowEmail: remoteSaved.allowEmail === true,
        allowWhatsapp: remoteSaved.allowWhatsapp === true,
        submittedAt: Date.parse(remoteSaved.submitted_at) || Date.now()
      };
      localStorage.setItem(REGISTRATION_STORAGE_KEY, JSON.stringify(saved));
      closeRegistrationPrompt();
      return;
    }
  } catch (_) {
    // Fall back to WebEngine storage if the local status endpoint is unavailable.
  }
  const saved = getSavedRegistration();
  if(saved && saved.submittedAt) {
    // Migrate older installs to durable app-data storage.
    fetch("/api/registration-state", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nickname: saved.name, email: saved.email, whatsapp: saved.whatsapp,
        allow_email: !!saved.allowEmail, allow_whatsapp: !!saved.allowWhatsapp
      })
    }).catch(() => {});
    closeRegistrationPrompt();
    return;
  }
  showRegistrationPrompt(true);
}
$("#registrationSkipBtn")?.addEventListener("click",closeRegistrationPrompt);
$("#registrationEditBtn")?.addEventListener("click",()=>showRegistrationPrompt(true));
$("#registrationConfirmBtn")?.addEventListener("click",async()=>{const s=getSavedRegistration();if(!s)return showRegistrationPrompt(true);await submitRegistrationData(s,false,true);});
async function submitRegistrationData(data,updateLocation=true,confirmOnly=false){
  const button = $("#registrationSubmitBtn");
  if(button) button.disabled = true;
  setRegistrationStatus(confirmOnly ? "Confirming your details…" : "Submitting your details securely…");
  try {
    const sr = await fetch("/api/client-session", { cache: "no-store" });
    const sd = await sr.json();
    if(!sr.ok || !sd.session_id) throw new Error("Could not create a local session. Please try again.");
    localStorage.setItem("savevido_client_session_v1", sd.session_id);
    const body = {
      session_id: sd.session_id, nickname: data.name, email: data.email,
      whatsapp_number: data.whatsapp, allow_email: !!data.allowEmail,
      allow_whatsapp: !!data.allowWhatsapp, share_activity: !!data.shareActivity,
      update_location: false, location_consent: false
    };
    const response = await fetch(registrationEndpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    const result = await response.json();
    if(!response.ok || !result.ok) throw new Error(result.error || "Could not save your details.");

    const cr = await fetch("/api/download-activity-consent", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !!data.shareActivity })
    });
    const cd = await cr.json();
    if(!cr.ok || !cd.ok) throw new Error("Details were sent, but the activity preference could not be applied. Please try again.");

    const localResponse = await fetch("/api/registration-state", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nickname: data.name, email: data.email, whatsapp: data.whatsapp,
        allow_email: !!data.allowEmail, allow_whatsapp: !!data.allowWhatsapp
      })
    });
    const localResult = await localResponse.json();
    if(!localResponse.ok || !localResult.ok) throw new Error(localResult.error || "Your details reached the database, but could not be remembered on this device.");

    localStorage.setItem("savevido_activity_sharing_enabled_v1", data.shareActivity ? "true" : "false");
    const previous = getSavedRegistration() || {};
    const saved = {
      ...data, submittedAt: Date.now(), locationShared: updateLocation ? !!body.location_consent : !!previous.locationShared,
      sessionId: sd.session_id, location: previous.location || null
    };
    localStorage.setItem(REGISTRATION_STORAGE_KEY, JSON.stringify(saved));
    closeRegistrationPrompt();
  } catch(e) {
    setRegistrationStatus(e.message || "Could not submit your details.", true);
  } finally {
    if(button) button.disabled = false;
  }
}
registrationForm?.addEventListener("submit",async event=>{event.preventDefault();const d={name:$("#registrationName").value.trim(),email:$("#registrationEmail").value.trim(),whatsapp:$("#registrationWhatsapp").value.trim(),allowEmail:$("#registrationEmailUpdates").checked,allowWhatsapp:$("#registrationWhatsappUpdates").checked,shareActivity:localStorage.getItem("savevido_activity_sharing_enabled_v1")==="true"};if(d.name.length<2||(!d.email&&!d.whatsapp)){setRegistrationStatus("Enter your name and at least one contact method.",true);return;}if(d.allowEmail&&!d.email){setRegistrationStatus("Enter an email address before allowing email messages.",true);return;}if(d.allowWhatsapp&&!d.whatsapp){setRegistrationStatus("Enter a WhatsApp number before allowing WhatsApp messages.",true);return;}if(d.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(d.email)){setRegistrationStatus("Enter a valid email address.",true);return;}if(d.whatsapp&&!/^\+[1-9][0-9]{7,14}$/.test(d.whatsapp)){setRegistrationStatus("Use WhatsApp international format, e.g. +923001234567.",true);return;}await submitRegistrationData(d,false,false);});
window.addEventListener("pagehide",()=>{try{if(localStorage.getItem("savevido_activity_sharing_enabled_v1")!=="true"||localStorage.getItem("savevido_location_consent_v1")!=="allowed")return;const location=JSON.parse(sessionStorage.getItem(LOCATION_PENDING_KEY)||"null"),sessionId=localStorage.getItem("savevido_client_session_v1");if(!location||!sessionId||!Number.isFinite(Number(location.latitude))||!Number.isFinite(Number(location.longitude)))return;const payload={session_id:sessionId,latitude:location.latitude,longitude:location.longitude,location_accuracy_m:location.location_accuracy_m,location_captured_at:location.captured_at,location_consent:true,activity_sharing:true};navigator.sendBeacon(exitLocationEndpoint,new Blob([JSON.stringify(payload)],{type:"application/json"}));}catch(_){}});

async function requestLocationOnce() {
  if (!new URLSearchParams(window.location.search).has("desktop")) return;

  let activityEnabled = false;
  try {
    const [activity, session] = await Promise.all([
      fetch("/api/download-activity-consent", { cache: "no-store" }),
      fetch("/api/client-session", { cache: "no-store" })
    ]);
    if (activity.ok) {
      const a = await activity.json();
      activityEnabled = a.enabled === true;
      localStorage.setItem("savevido_activity_sharing_enabled_v1", activityEnabled ? "true" : "false");
    }
    if (session.ok) {
      const data = await session.json();
      if (data.session_id) localStorage.setItem("savevido_client_session_v1", data.session_id);
    }
  } catch (_) {}

  const prompt = $("#locationConsentPrompt");
  if (!prompt) { initializeRegistrationPrompt(); return; }
  const status = $("#locationConsentStatus"), allow = $("#locationAllowBtn"), deny = $("#locationDenyBtn"), turnOn = $("#locationTurnOnBtn");
  const title = $("#locationConsentTitle"), eyebrow = prompt.querySelector(".eyebrow"), description = title?.nextElementSibling;
  const activityDecisionKey = "savevido_activity_consent_prompt_v2";
  let savedDecision = null, checkingLocation = false, refreshListenersAdded = false;

  const saveDecision = async decision => {
    const response = await fetch("/api/location-consent", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision })
    });
    if (!response.ok) throw new Error("Could not save your location permission on this device.");
    localStorage.setItem("savevido_location_consent_v1", decision);
  };
  const setActivityConsent = async enabled => {
    const response = await fetch("/api/download-activity-consent", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled })
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "Could not save your database permission.");
    activityEnabled = enabled;
    localStorage.setItem("savevido_activity_sharing_enabled_v1", enabled ? "true" : "false");
  };
  const clearLocation = () => {
    sessionStorage.removeItem(LOCATION_PENDING_KEY);
    fetch("/api/location-capture", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clear: true })
    }).catch(() => {});
  };
  const showConsent = () => {
    if (eyebrow) eyebrow.textContent = "OPTIONAL · DATABASE CONSENT";
    if (title) title.textContent = "Allow your location for our database?";
    if (description) description.textContent = "If you allow, SaveVido will record download successes and errors, the source link and download details, together with a fresh location when a download finishes or fails and when you exit. Records are linked to your submitted contact details through a session ID. Location is not tracked continuously. You can choose Not now and use the app without sending this activity.";
    if (allow) { allow.hidden = false; allow.textContent = "Allow for database"; }
    if (deny) { deny.hidden = false; deny.textContent = "Not now"; }
    if (turnOn) turnOn.hidden = true;
    if (status) status.textContent = "";
    prompt.hidden = false;
  };
  const showLocationOff = () => {
    if (eyebrow) eyebrow.textContent = "LOCATION UNAVAILABLE";
    if (title) title.textContent = "Turn on location access";
    if (description) description.textContent = "Windows or SaveVido could not provide a fresh location. Enable Location Services and allow SaveVido to access it, then try again. No location is attached unless a fresh reading is available.";
    if (allow) { allow.hidden = false; allow.textContent = "Try again"; }
    if (deny) { deny.hidden = false; deny.textContent = "Continue without location"; }
    if (turnOn) turnOn.hidden = true;
    if (status) status.textContent = "";
    prompt.hidden = false;
  };
  const checkDeviceLocation = async () => {
    if (checkingLocation) return false;
    checkingLocation = true;
    try {
      if (!navigator.geolocation) throw new Error("Location API unavailable");
      const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: false, timeout: 10000, maximumAge: 0
      }));
      const data = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        location_accuracy_m: position.coords.accuracy
      };
      const response = await fetch("/api/location-capture", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
      });
      if (!response.ok) throw new Error("Could not save the location permission state.");
      const saved = await response.json();
      data.captured_at = saved.captured_at || new Date().toISOString();
      sessionStorage.setItem(LOCATION_PENDING_KEY, JSON.stringify(data));
      prompt.hidden = true;
      return true;
    } catch (_) {
      clearLocation();
      showLocationOff();
      return false;
    } finally {
      checkingLocation = false;
    }
  };
  const addRefreshListeners = () => {
    if (refreshListenersAdded) return;
    refreshListenersAdded = true;
    const refresh = async () => {
      if (savedDecision === "allowed" && activityEnabled && await checkDeviceLocation()) initializeRegistrationPrompt();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  };

  allow?.addEventListener("click", async () => {
    allow.disabled = true;
    if (deny) deny.disabled = true;
    if (status) status.textContent = "Saving permission and checking your location…";
    try {
      await saveDecision("allowed");
      await setActivityConsent(true);
      localStorage.setItem(activityDecisionKey, "allowed");
      savedDecision = "allowed";
      addRefreshListeners();
      if (await checkDeviceLocation()) initializeRegistrationPrompt();
    } catch (error) {
      if (status) status.textContent = error.message || "Could not save your permission.";
    } finally {
      allow.disabled = false;
      if (deny) deny.disabled = false;
    }
  });
  deny?.addEventListener("click", async () => {
    deny.disabled = true;
    try {
      await setActivityConsent(false);
      await saveDecision("denied");
      localStorage.setItem(activityDecisionKey, "denied");
      savedDecision = "denied";
      clearLocation();
      prompt.hidden = true;
      initializeRegistrationPrompt();
    } catch (error) {
      if (status) status.textContent = error.message || "Could not save your choice.";
    } finally {
      deny.disabled = false;
    }
  });

  try {
    const saved = await fetch("/api/location-consent", { cache: "no-store" }).then(response =>
      response.ok ? response.json() : Promise.reject(new Error("Could not read saved location permission."))
    );
    savedDecision = saved.decision;
    if (savedDecision) localStorage.setItem("savevido_location_consent_v1", savedDecision);
  } catch (_) {
    if (status) status.textContent = "Could not check your saved location permission. Please try again.";
    showConsent();
    return;
  }

  const activityDecision = localStorage.getItem(activityDecisionKey);
  if (activityDecision === "denied") {
    if (activityEnabled) await setActivityConsent(false).catch(() => {});
    initializeRegistrationPrompt();
    return;
  }
  if (activityEnabled && savedDecision === "allowed") {
    localStorage.setItem(activityDecisionKey, "allowed");
    addRefreshListeners();
    if (await checkDeviceLocation()) initializeRegistrationPrompt();
    return;
  }
  showConsent();
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", requestLocationOnce, { once: true }); else requestLocationOnce();
feedbackForm?.addEventListener("submit", async event => {
  event.preventDefault(); const form = event.currentTarget; const button = form.querySelector('button[type="submit"]');
  const nickname = $("#name").value.trim(), email = $("#feedbackEmail").value.trim(), whatsapp = $("#feedbackWhatsapp").value.trim(), message = $("#comment").value.trim();
  if (nickname.length < 2 || !message || (!email && !whatsapp)) { feedbackStatus.textContent = "Enter your name, message, and at least one contact method (email or WhatsApp)."; feedbackStatus.className = "status error"; return; }
  button.disabled = true; button.textContent = "Sending feedback…"; feedbackStatus.textContent = "Sending your feedback securely…"; feedbackStatus.className = "status";
  try {
    let location = null; try { location = JSON.parse(sessionStorage.getItem(LOCATION_PENDING_KEY) || "null"); } catch (_) {}
    const urlMatch = message.match(/^Url:\s*(https?:\/\/\S+)/im), appMatch = message.match(/^Site\/App:\s*(.*)$/im), errorMatch = message.match(/^Error:\s*([\s\S]*?)(?:\n\s*\n|$)/im);
    const response = await fetch(feedbackEndpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      nickname, email, whatsapp_number: whatsapp, message, source_url: urlMatch ? urlMatch[1] : "", source_app: appMatch ? appMatch[1].trim() : "SaveVido",
      error_details: errorMatch ? errorMatch[1].trim() : "", location_consent: Boolean(location), ...(location || {}), website: $("#feedbackWebsite").value
    }) });
    const data = await response.json(); if (!response.ok || !data.ok) throw new Error(data.error || "Could not save your feedback.");
    feedbackStatus.textContent = data.message || "Thank you. Your feedback was saved securely."; feedbackStatus.className = "status success";
    sessionStorage.removeItem(LOCATION_PENDING_KEY); form.reset();
  } catch (error) { feedbackStatus.textContent = error.message || "Could not save your feedback."; feedbackStatus.className = "status error"; }
  finally { button.disabled = false; button.innerHTML = "Send feedback <span>↗</span>"; }
});
const revealObserver = new IntersectionObserver(
  (entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add("visible");
        revealObserver.unobserve(entry.target);
      }
    });
  },
  {
    threshold: 0.12
  }
);

document.querySelectorAll(".reveal").forEach((element, index) => {
  element.style.transitionDelay =
    `${Math.min(index * 45, 260)}ms`;

  revealObserver.observe(element);
});

urlInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    fetchButton.click();
  }
});

// Persistent SaveVido download history drawer.
const historyToggle = $("#historyToggle");
const historyDrawer = $("#historyDrawer");
const historyClose = $("#historyClose");
const historyBackdrop = $("#historyBackdrop");
const historyList = $("#historyList");
const historyCount = $("#historyCount");
const enableNotificationsButton = $("#enableNotificationsBtn");
let lastNotificationUpdate = 0;

enableNotificationsButton?.addEventListener("click", async () => {
  if (!("Notification" in window)) {
    alert("This browser does not support notifications.");
    return;
  }
  try {
    const permission = await Notification.requestPermission();
    if (permission === "granted") {
      enableNotificationsButton.textContent = "Notifications enabled";
      enableNotificationsButton.disabled = true;
    } else {
      alert("Please allow notifications for SaveVido in your browser settings.");
    }
  } catch (error) {
    alert(error.message || "Could not enable notifications.");
  }
});

async function postDownloadNotification(title, body, tag) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  if (!("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.ready;
    await registration.showNotification(title, {
      body,
      tag: `savevido-${tag}`,
      renotify: false,
      silent: true,
      icon: "/static/icon-192.png",
      badge: "/static/icon-192.png"
    });
  } catch (error) {
    console.debug("SaveVido notification unavailable:", error);
  }
}

function updateDownloadNotification(job) {
  const now = Date.now();
  if (now - lastNotificationUpdate < 5000) return;
  lastNotificationUpdate = now;
  const percent = Number(job.percent || 0).toFixed(0);
  const amount = formatBytes(job.downloaded_bytes || 0);
  const total = formatBytes(job.total_bytes || 0);
  const title = job.title || "Your download";
  postDownloadNotification("SaveVido · Downloading", `${title} — ${percent}% · ${amount} / ${total}`, job.id);
}

async function showCompletedNotification(job) {
  await postDownloadNotification(
    "SaveVido · Download complete",
    job.title || "Your file is ready.",
    job.id
  );
}

function setHistoryOpen(open) {
  if (!historyDrawer) return;
  historyDrawer.classList.toggle("open", open);
  historyDrawer.setAttribute("aria-hidden", String(!open));
  historyToggle?.setAttribute("aria-expanded", String(open));
  if (historyBackdrop) historyBackdrop.hidden = !open;
  document.body.classList.toggle("history-open", open);
  if (open) loadDownloadHistory();
}

function renderDownloadHistory(items) {
  if (!historyList) return;
  if (historyCount) historyCount.textContent = String(items.length);
  if (!items.length) {
    historyList.innerHTML = '<p class="history-empty">No downloads yet. Completed and resumable downloads will appear here.</p>';
    return;
  }

  historyList.innerHTML = items.map(item => {
    const title = escapeHtml(item.title || "Downloaded media");
    const meta = [item.platform, item.quality, item.file_type, formatBytes(item.file_size || 0)]
      .filter(Boolean).map(escapeHtml).join(" · ");
    const date = escapeHtml(item.created_at || "");
    const status = item.status || "completed";
    const jobId = item.job_id ? escapeHtml(item.job_id) : "";
    const active = ["starting", "preparing", "downloading", "processing"].includes(status);
    const resumable = ["paused", "network_error"].includes(status);
    const removeButton = item.id
      ? `<button type="button" class="history-remove" data-remove-history="${Number(item.id)}" aria-label="Remove from history">×</button>`
      : "";
    let action = '<span class="history-file-missing">File unavailable</span>';
    if (status === "completed" && item.job_id && item.file_exists) {
      action = `<button type="button" class="history-open-folder" data-open-job="${jobId}">Open folder</button>`;
    } else if (resumable) {
      action = `<button type="button" class="history-open-folder" data-resume-job="${jobId}">Resume</button>`;
    } else if (status === "downloading") {
      action = `<button type="button" class="history-open-folder" data-pause-job="${jobId}">Pause</button>`;
    } else if (active) {
      action = '<span class="history-file-missing">Working…</span>';
    }
    const percent = Math.max(0, Math.min(100, Number(item.percent || 0)));
    const progress = status === "completed"
      ? "Completed"
      : `${escapeHtml(status.replaceAll("_", " "))} · ${percent.toFixed(1)}% · ${formatBytes(item.downloaded_bytes || 0)} / ${formatBytes(item.total_bytes || 0)}`;
    const progressTrack = status === "completed" ? "" : `
      <div class="history-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
        <div class="history-progress-fill" style="width:${percent}%"></div>
      </div>`;
    let controls = action;
    if (jobId && active) {
      controls = `<button type="button" class="history-open-folder" data-pause-job="${jobId}">Pause</button>
        <button type="button" class="history-cancel" data-cancel-job="${jobId}">Cancel</button>`;
    } else if (jobId && resumable) {
      controls = `<button type="button" class="history-open-folder" data-resume-job="${jobId}">Resume</button>
        <button type="button" class="history-cancel" data-cancel-job="${jobId}">Cancel</button>`;
    }
    return `
      <article class="history-item" data-history-id="${Number(item.id) || ""}" data-job-id="${jobId}">
        <div class="history-item-heading">
          <strong title="${title}">${title}</strong>
          ${removeButton}
        </div>
        <p>${meta}</p>
        <small>${date}</small>
        <div class="history-live-progress">${progress}</div>
        ${progressTrack}
        <div class="history-item-actions">${controls}</div>
      </article>
    `;
  }).join("");
}

async function loadDownloadHistory() {
  if (!historyList) return;
  try {
    const response = await fetch("/api/history");
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "Could not load history.");
    renderDownloadHistory(data.items || []);
  } catch (error) {
    historyList.innerHTML = `<p class="history-empty">${escapeHtml(error.message || "History could not be loaded.")}</p>`;
  }
}

historyToggle?.addEventListener("click", () => {
  setHistoryOpen(!historyDrawer.classList.contains("open"));
});
historyClose?.addEventListener("click", () => setHistoryOpen(false));
historyBackdrop?.addEventListener("click", () => setHistoryOpen(false));

async function monitorHistoryJob(jobId, itemElement) {
  while (itemElement?.isConnected) {
    await new Promise(resolve => setTimeout(resolve, 1200));
    try {
      const response = await fetch(`/api/download/${encodeURIComponent(jobId)}/status`);
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "Status unavailable.");
      const job = data.job;
      const statusElement = itemElement.querySelector(".history-live-progress");
      const progressFill = itemElement.querySelector(".history-progress-fill");
      const progressTrack = itemElement.querySelector(".history-progress-track");
      const percent = Math.max(0, Math.min(100, Number(job.percent || 0)));
      if (statusElement) {
        statusElement.textContent =
          `${job.status} · ${percent.toFixed(1)}% · ${formatBytes(job.downloaded_bytes || 0)} / ${formatBytes(job.total_bytes || 0)}`;
      }
      if (progressFill) progressFill.style.width = `${percent}%`;
      if (progressTrack) progressTrack.setAttribute("aria-valuenow", String(percent));
      if (["paused", "network_error", "completed", "error", "cancelled"].includes(job.status)) {
        await loadDownloadHistory();
        return;
      }
    } catch (error) {
      const statusElement = itemElement.querySelector(".history-live-progress");
      if (statusElement) statusElement.textContent = error.message || "Waiting for status…";
      return;
    }
  }
}

historyList?.addEventListener("click", async (event) => {
  const removeButton = event.target.closest("[data-remove-history]");
  if (removeButton) {
    const historyId = Number(removeButton.dataset.removeHistory);
    removeButton.disabled = true;
    try {
      const response = await fetch(`/api/history/${historyId}`, { method: "DELETE" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not remove history item.");
      await loadDownloadHistory();
    } catch (error) {
      removeButton.disabled = false;
      alert(error.message || "Could not remove history item.");
    }
    return;
  }

  const resumeButton = event.target.closest("[data-resume-job]");
  if (resumeButton) {
    const jobId = resumeButton.dataset.resumeJob;
    const itemElement = resumeButton.closest(".history-item");
    resumeButton.disabled = true;
    try {
      const response = await fetch(`/api/download/${encodeURIComponent(jobId)}/resume`, { method: "POST" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not resume download.");
      const panel = createDownloadPanel(jobId, itemElement?.querySelector(".history-item-heading strong")?.textContent || "Resuming download...");
      panel.dataset.sourceUrl = itemElement?.dataset.sourceUrl || "";
      // Close the history drawer so the restored live progress panel is visible.
      setHistoryOpen(false);
      panel.scrollIntoView({ behavior: "auto", block: "center" });
      const statusResponse = await fetch(`/api/download/${encodeURIComponent(jobId)}/status`);
      const statusData = await statusResponse.json();
      if (statusResponse.ok && statusData.ok) {
        const job = statusData.job;
        updateDownloadProgress(
          panel,
          Number(job.percent || 0),
          formatBytes(job.downloaded_bytes || 0),
          formatBytes(job.total_bytes || 0),
          formatBytes(job.speed || 0)
        );
      }
      showRunningControls(panel);
      setDownloadProgressMessage(panel, "Resuming from saved progress...");
      const media = {
        title: itemElement?.querySelector(".history-item-heading strong")?.textContent || "video",
        mode: statusData?.job?.mode || "video",
      };
      monitorDownload(jobId, panel, media).catch(error => {
        console.error("Resumed download monitor error:", error);
        setDownloadProgressMessage(panel, error.message || "Download failed.", true);
        disableDownloadControls(panel);
      });
      await loadDownloadHistory();
    } catch (error) {
      resumeButton.disabled = false;
      alert(error.message || "Could not resume download.");
    }
    return;
  }

  const cancelButton = event.target.closest("[data-cancel-job]");
  if (cancelButton) {
    const jobId = cancelButton.dataset.cancelJob;
    cancelButton.disabled = true;
    try {
      const response = await fetch(`/api/download/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not cancel download.");
      await loadDownloadHistory();
    } catch (error) {
      cancelButton.disabled = false;
      alert(error.message || "Could not cancel download.");
    }
    return;
  }

  const pauseButton = event.target.closest("[data-pause-job]");
  if (pauseButton) {
    const jobId = pauseButton.dataset.pauseJob;
    pauseButton.disabled = true;
    try {
      const response = await fetch(`/api/download/${encodeURIComponent(jobId)}/pause`, { method: "POST" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not pause download.");
      await loadDownloadHistory();
    } catch (error) {
      pauseButton.disabled = false;
      alert(error.message || "Could not pause download.");
    }
    return;
  }

  const openButton = event.target.closest("[data-open-job]");
  if (openButton) {
    openButton.disabled = true;
    try {
      const response = await fetch(`/api/download/${encodeURIComponent(openButton.dataset.openJob)}/open-folder`, { method: "POST" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not open folder.");
    } catch (error) {
      alert(error.message || "Open folder is available in the local desktop app.");
    } finally {
      openButton.disabled = false;
    }
  }
});

loadDownloadHistory();


// Local desktop download-folder selection.
const browseLocationButton = $("#browseDownloadLocationBtn");
const downloadLocationPath = $("#downloadLocationPath");

async function refreshDownloadLocation() {
  if (!downloadLocationPath) return;
  try {
    const response = await fetch("/api/download-location");
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "Unavailable");
    downloadLocationPath.textContent = data.path;
    downloadLocationPath.title = data.path;
  } catch (_) {
    downloadLocationPath.textContent = "Available in the local desktop app";
  }
}

browseLocationButton?.addEventListener("click", async () => {
  if (new URLSearchParams(window.location.search).has("desktop")) {
    window.location.href = "savevido://browse-location";
    return;
  }
  setStatus("Folder selection is available in the local desktop app.", "error");
});
window.addEventListener("savevido-location-changed", event => {
  const path = event.detail?.path || "";
  if (downloadLocationPath && path) {
    downloadLocationPath.textContent = path;
    downloadLocationPath.title = path;
    setStatus("Download folder updated.", "success");
  }
});
window.addEventListener("savevido-location-error", event => {
  setStatus(event.detail?.error || "Could not update the download folder.", "error");
});

refreshDownloadLocation();


// A shared Android link is prefilled for the user to review before fetching.
if (urlInput?.value?.trim()) {
  setStatus("Shared link received. Fetch media to review it before downloading.", "success");
}

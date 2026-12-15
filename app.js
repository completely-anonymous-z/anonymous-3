(() => {
  "use strict";

  const state = {
    manifest: null,
    mode: "grid", // grid | curtain | loupe | overview
    activeStem: "clip-01",
    arFilter: "ALL",
    search: "",
    // Grid mode
    visibleMethods: new Set(["lanczos", "model_a", "model_b"]),
    gridCols: 2, // 1 | 2 | 3
    pixelated: false,
    zoom: 1,
    panX: 0,
    panY: 0,
    // Video transport
    playing: false,
    currentTime: 0,
    speed: 1.0,
    loop: true,
    muted: true,
    // Curtain mode
    curtainLeft: "model_a",
    curtainRight: "model_b",
    curtainPos: 50,
    curtainFit: "fit", // fit | large
    blinkFlip: false,
    // Loupe mode (live frame capture from original CRF16 videos)
    loupeRefMethod: "model_a",
    loupeCx: 0.5,
    loupeCy: 0.5,
    loupeSizePx: 220,
    loupePixelated: true,
    // Overview sort
    sortKey: "index",
    sortDir: 1,
  };

  let activeVideos = [];
  let loupeVideos = {}; // methodId -> HTMLVideoElement
  let syncRafId = null;

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function getMethod(id) {
    return state.manifest.methods.find((m) => m.id === id);
  }

  function getActiveClip() {
    return (
      state.manifest.clips.find((c) => c.stem === state.activeStem) ||
      state.manifest.clips[0]
    );
  }

  function getFilteredClips() {
    const q = state.search.trim().toLowerCase();
    return state.manifest.clips.filter((c) => {
      if (state.arFilter !== "ALL" && c.aspect !== state.arFilter) return false;
      if (q) {
        const hay = `${c.stem} ${c.label} ${c.aspect} ${c.in_wh.join("x")} ${c.out_wh.join("x")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function fmt(v, digits = 3, suffix = "") {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    return Number(v).toFixed(digits) + suffix;
  }

  function defaultPreviewTime(c) {
    const kf20 = c && c.keyframes && c.keyframes.find((k) => k.tag === "kf20");
    return kf20 ? kf20.frame / 24.0 + 0.001 : 0;
  }

  function updateHash() {
    const h = `#mode=${state.mode}&clip=${encodeURIComponent(state.activeStem)}`;
    if (window.location.hash !== h) {
      history.replaceState(null, "", h);
    }
  }

  function parseHash() {
    const h = (window.location.hash || "").replace(/^#/, "");
    if (!h) return;
    const params = new URLSearchParams(h);
    const m = params.get("mode");
    if (["grid", "curtain", "loupe", "overview"].includes(m)) state.mode = m;
    const c = params.get("clip");
    if (c && state.manifest.clips.some((x) => x.stem === c)) state.activeStem = c;
  }

  // ---------------- Header & Sidebar ----------------

  function renderHeader() {
    const ds = state.manifest.dataset;
    $("#headerDatasetMeta").textContent = `${ds.clip_count} Clips · ${ds.total_frames.toLocaleString()} Frames · ${ds.scale} Multi-AR · 24fps`;
    $$(".mode-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === state.mode);
    });
  }

  function renderSidebar() {
    const list = $("#clipList");
    const clips = getFilteredClips();
    list.innerHTML = clips
      .map((c) => {
        const ma = c.metrics.model_a;
        const mb = c.metrics.model_b;
        const active = c.stem === state.activeStem ? "active" : "";
        return `
          <div class="clip-item ${active}" data-stem="${c.stem}">
            <div class="clip-thumb-wrap">
              ${c.storyboard_url ? `<img class="clip-thumb" loading="lazy" src="${c.storyboard_url}" alt="${c.label}" />` : ""}
              <span class="clip-ar-tag">${c.aspect}</span>
            </div>
            <div class="clip-item-top">
              <span class="clip-stem">${c.label}</span>
              <span class="clip-meta-small">${c.frames}f · ${c.dur_s}s</span>
            </div>
            <div class="clip-meta-small">${c.in_wh[0]}×${c.in_wh[1]} → ${c.out_wh[0]}×${c.out_wh[1]}</div>
            <div class="clip-hf-strip" title="High-Frequency Gain vs Lanczos 1.5x">
              <span class="hf-chip" style="color:var(--c-model-a)">A ${ma.hf_gain_ratio.toFixed(2)}×</span>
              <span class="hf-chip" style="color:var(--c-model-b)">B ${mb.hf_gain_ratio.toFixed(2)}×</span>
            </div>
          </div>
        `;
      })
      .join("");

    list.querySelectorAll(".clip-item").forEach((el) => {
      el.addEventListener("click", () => selectClip(el.dataset.stem));
    });
  }

  function renderClipBar() {
    const clipBar = $("#clipBar");
    if (state.mode === "overview") {
      clipBar.style.display = "none";
      return;
    }
    clipBar.style.display = "flex";
    const c = getActiveClip();
    $("#activeClipTitle").textContent = c.label;
    $("#activeClipRes").textContent = `LR ${c.in_wh[0]}×${c.in_wh[1]} → HR ${c.out_wh[0]}×${c.out_wh[1]}`;
    $("#activeClipFrames").textContent = `${c.frames}f · ${c.dur_s}s · 24fps`;
    $("#activeClipAr").textContent = c.aspect;

    const ma = c.metrics.model_a;
    const mb = c.metrics.model_b;
    $("#activeClipHfBadge").innerHTML =
      `HF Gain: <span style="color:var(--c-model-a)">Model A ${ma.hf_gain_ratio.toFixed(2)}×</span> · ` +
      `<span style="color:var(--c-model-b)">Model B ${mb.hf_gain_ratio.toFixed(2)}×</span>`;
  }

  // ---------------- Video Sync Engine ----------------

  function stopSyncLoop() {
    if (syncRafId !== null) {
      cancelAnimationFrame(syncRafId);
      syncRafId = null;
    }
  }

  function cleanupVideos() {
    stopSyncLoop();
    activeVideos.forEach((v) => {
      try {
        v.pause();
        v.removeAttribute("src");
        v.load();
      } catch (_) {}
    });
    activeVideos = [];
    loupeVideos = {};
    state.playing = false;
    updatePlayButton();
  }

  function updatePlayButton() {
    const btn = $("#btnPlayPause");
    if (!btn) return;
    btn.textContent = state.playing ? "⏸ Pause" : "▶ Play";
    btn.classList.toggle("active", state.playing);
  }

  function updateTimecode(t) {
    const c = getActiveClip();
    const dur = c.dur_s || 1;
    const clamped = Math.max(0, Math.min(dur, t || 0));
    const frame = Math.min(c.frames - 1, Math.max(0, Math.round(clamped * 24)));
    $("#timecode").textContent = `${clamped.toFixed(2)}s / ${dur.toFixed(2)}s · f${frame}`;
    const slider = $("#scrubSlider");
    if (slider) {
      slider.max = String(dur);
      slider.value = String(clamped);
    }
  }

  function seekAll(t) {
    const c = getActiveClip();
    const dur = Math.max(0, (c.frames - 1) / 24.0);
    const target = Math.max(0, Math.min(dur, t));
    state.currentTime = target;
    activeVideos.forEach((v) => {
      try {
        if (Math.abs((v.currentTime || 0) - target) > 0.005) {
          v.currentTime = target;
        }
      } catch (_) {}
    });
    updateTimecode(target);
  }

  function stepFrames(delta) {
    pauseAll();
    const cur = activeVideos.length ? activeVideos[0].currentTime : state.currentTime;
    const curFrame = Math.round(cur * 24);
    const nextFrame = Math.max(0, Math.min(getActiveClip().frames - 1, curFrame + delta));
    seekAll(nextFrame / 24.0 + 0.001);
  }

  function applyAudioMute() {
    activeVideos.forEach((v, idx) => {
      v.muted = state.muted || idx !== 0;
    });
    const btn = $("#btnMute");
    if (btn) {
      btn.textContent = state.muted ? "🔇 Muted" : "🔊 Audio";
      btn.classList.toggle("active", !state.muted);
    }
  }

  function applyPlaybackRate() {
    activeVideos.forEach((v) => {
      v.playbackRate = state.speed;
      v.loop = state.loop;
    });
  }

  async function playAll() {
    if (!activeVideos.length) return;
    applyPlaybackRate();
    applyAudioMute();
    const master = activeVideos[0];
    const t = master.currentTime || state.currentTime || 0;
    activeVideos.forEach((v) => {
      if (Math.abs((v.currentTime || 0) - t) > 0.04) {
        try { v.currentTime = t; } catch (_) {}
      }
    });
    state.playing = true;
    updatePlayButton();
    await Promise.all(activeVideos.map((v) => v.play().catch(() => {})));
    startSyncLoop();
  }

  function pauseAll() {
    stopSyncLoop();
    state.playing = false;
    activeVideos.forEach((v) => {
      try { v.pause(); } catch (_) {}
    });
    if (activeVideos.length) {
      state.currentTime = activeVideos[0].currentTime || 0;
      seekAll(state.currentTime);
    }
    updatePlayButton();
  }

  function togglePlay() {
    if (state.playing) pauseAll();
    else playAll();
  }

  function startSyncLoop() {
    stopSyncLoop();
    const tick = () => {
      if (!state.playing || !activeVideos.length) return;
      const master = activeVideos[0];
      const mt = master.currentTime || 0;
      state.currentTime = mt;
      updateTimecode(mt);

      for (let i = 1; i < activeVideos.length; i++) {
        const v = activeVideos[i];
        if (v.readyState >= 2) {
          const diff = Math.abs(v.currentTime - mt);
          if (diff > 0.065) {
            try { v.currentTime = mt; } catch (_) {}
          }
          if (v.paused && !master.paused) {
            v.play().catch(() => {});
          }
        }
      }
      if (state.mode === "loupe") {
        drawLoupeCrops();
      }
      if (master.ended && !state.loop) {
        pauseAll();
        return;
      }
      syncRafId = requestAnimationFrame(tick);
    };
    syncRafId = requestAnimationFrame(tick);
  }

  // ---------------- Zoom & Pan Helpers ----------------

  function clampPan() {
    if (state.zoom <= 1) {
      state.panX = 0;
      state.panY = 0;
      return;
    }
    const maxPct = ((state.zoom - 1) / (2 * state.zoom)) * 100;
    state.panX = Math.max(-maxPct, Math.min(maxPct, state.panX));
    state.panY = Math.max(-maxPct, Math.min(maxPct, state.panY));
  }

  function applyZoomPanTransform() {
    clampPan();
    const tf = `scale(${state.zoom}) translate(${state.panX}%, ${state.panY}%)`;
    $$(".sync-zoom-target").forEach((el) => {
      el.style.transform = tf;
    });
    $$(".zoom-btn").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.zoom) === state.zoom);
    });
  }

  function resetZoomPan() {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    applyZoomPanTransform();
    const st = $("#curtainStage");
    if (st) st.classList.remove("can-pan");
  }

  function bindZoomPan(container) {
    let dragging = false;
    let startX = 0, startY = 0, origPanX = 0, origPanY = 0;

    container.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.altKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.25 : 0.8;
      state.zoom = Math.max(1, Math.min(6, +(state.zoom * factor).toFixed(2)));
      applyZoomPanTransform();
    }, { passive: false });

    container.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      if (state.zoom <= 1) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      origPanX = state.panX;
      origPanY = state.panY;
      container.classList.add("panning");
      container.setPointerCapture(e.pointerId);
    });

    container.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const rect = container.getBoundingClientRect();
      const dxPct = ((e.clientX - startX) / Math.max(rect.width, 1)) * (100 / state.zoom);
      const dyPct = ((e.clientY - startY) / Math.max(rect.height, 1)) * (100 / state.zoom);
      state.panX = origPanX + dxPct;
      state.panY = origPanY + dyPct;
      applyZoomPanTransform();
    });

    const endDrag = () => {
      dragging = false;
      container.classList.remove("panning");
    };
    container.addEventListener("pointerup", endDrag);
    container.addEventListener("pointercancel", endDrag);
    container.addEventListener("dblclick", () => {
      if (state.zoom === 1) {
        state.zoom = 2.5;
        applyZoomPanTransform();
      } else {
        resetZoomPan();
      }
    });
  }

  // ---------------- Mode 1: Sync Video Grid ----------------

  function renderGridToolbar() {
    const tb = $("#modeToolbar");
    const methodPills = state.manifest.methods
      .map((m) => {
        const active = state.visibleMethods.has(m.id) ? "active" : "";
        return `
          <button class="method-toggle ${active}" data-mid="${m.id}" style="--m-color:${m.color}" title="${m.desc}">
            <span class="method-dot" style="background:${m.color}"></span>
            ${m.label}
          </button>
        `;
      })
      .join("");

    tb.innerHTML = `
      <div class="toolbar-group">
        <span class="toolbar-label">Methods</span>
        ${methodPills}
      </div>
      <div class="toolbar-group">
        <span class="toolbar-label">Layout</span>
        <button class="cols-btn ${state.gridCols === 1 ? "active" : ""}" data-cols="1">1-Col XL</button>
        <button class="cols-btn ${state.gridCols === 2 ? "active" : ""}" data-cols="2">2-Col Large</button>
        <button class="cols-btn ${state.gridCols === 3 ? "active" : ""}" data-cols="3">3-Col Row</button>
      </div>
      <div class="toolbar-group">
        <span class="toolbar-label">Presets</span>
        <button class="preset-btn" data-preset="all3">All 3</button>
        <button class="preset-btn" data-preset="ab">Model A vs B</button>
      </div>
      <div class="toolbar-group">
        <span class="toolbar-label">Zoom</span>
        ${[1, 1.5, 2, 3, 4]
          .map((z) => `<button class="zoom-btn ${state.zoom === z ? "active" : ""}" data-zoom="${z}">${z}×</button>`)
          .join("")}
        <button id="btnResetZoom" title="Reset zoom & pan (R)">Reset</button>
        <button id="btnPixelated" class="${state.pixelated ? "active" : ""}" title="Nearest-neighbor pixel rendering">Pixelated</button>
      </div>
    `;

    tb.querySelectorAll(".method-toggle").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mid = btn.dataset.mid;
        if (state.visibleMethods.has(mid)) {
          if (state.visibleMethods.size > 1) state.visibleMethods.delete(mid);
        } else {
          state.visibleMethods.add(mid);
        }
        renderCurrentMode();
      });
    });

    tb.querySelectorAll(".cols-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.gridCols = Number(btn.dataset.cols);
        const grid = $("#stageContainer .video-grid");
        if (grid) {
          grid.classList.remove("cols-1", "cols-2", "cols-3");
          grid.classList.add(`cols-${state.gridCols}`);
        }
        tb.querySelectorAll(".cols-btn").forEach((b) =>
          b.classList.toggle("active", Number(b.dataset.cols) === state.gridCols)
        );
      });
    });

    tb.querySelectorAll(".preset-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.preset === "all3") state.visibleMethods = new Set(["lanczos", "model_a", "model_b"]);
        else if (btn.dataset.preset === "ab") state.visibleMethods = new Set(["model_a", "model_b"]);
        renderCurrentMode();
      });
    });

    tb.querySelectorAll(".zoom-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.zoom = Number(btn.dataset.zoom);
        applyZoomPanTransform();
      });
    });

    $("#btnResetZoom").addEventListener("click", resetZoomPan);
    $("#btnPixelated").addEventListener("click", () => {
      state.pixelated = !state.pixelated;
      $$(".video-viewport video").forEach((v) => v.classList.toggle("pixelated", state.pixelated));
      $("#btnPixelated").classList.toggle("active", state.pixelated);
    });
  }

  function renderGridStage() {
    cleanupVideos();
    const c = getActiveClip();
    const methods = state.manifest.methods.filter((m) => state.visibleMethods.has(m.id));
    const cols = methods.length === 1 ? 1 : state.gridCols;
    const arCss = `${c.out_wh[0]} / ${c.out_wh[1]}`;

    const cardsHtml = methods
      .map((m) => {
        const met = c.metrics[m.id];
        const resLabel = `${c.out_wh[0]}×${c.out_wh[1]}`;
        const footMetrics =
          m.id === "lanczos"
            ? `<span>HF <b>1.00×</b> (${fmt(met.hf_sr, 4)})</span><span>Flicker <b>${fmt(met.temp_accel_flicker, 4)}</b></span>`
            : `
              <span>HF <b style="color:${m.color}">${fmt(met.hf_gain_ratio, 3, "×")}</b></span>
              <span>Luma <b>${fmt(met.luma_drift_vs_lanc, 4)}</b></span>
              <span>RGB L1 <b>${fmt(met.rgb_l1_vs_lanc, 4)}</b></span>
              <span>Flicker <b>${fmt(met.temp_accel_flicker, 4)}</b></span>
            `;
        return `
          <section class="video-card" style="border-top:2px solid ${m.color}">
            <div class="video-card-head">
              <div class="card-title-row">
                <span class="method-dot" style="background:${m.color}"></span>
                <span class="card-method-name">${m.label}</span>
                <span class="card-tag">${m.tag}</span>
              </div>
              <div class="toolbar-group">
                <button class="btn-set-curtain-l" data-mid="${m.id}" title="Set as Curtain Left">Left</button>
                <button class="btn-set-curtain-r" data-mid="${m.id}" title="Set as Curtain Right">Right</button>
              </div>
            </div>
            <div class="video-viewport" style="--clip-ar:${arCss}" title="Ctrl+Wheel to zoom, drag to pan when zoomed, double-click 2.5x / reset">
              <video
                class="sync-zoom-target ${state.pixelated ? "pixelated" : ""}"
                data-mid="${m.id}"
                src="${c.videos[m.id]}"
                crossorigin="anonymous"
                preload="auto"
                playsinline
                muted
              ></video>
            </div>
            <div class="video-card-foot">
              <div class="metric-inline">${footMetrics}</div>
              <span>${resLabel}</span>
            </div>
          </section>
        `;
      })
      .join("");

    $("#stageContainer").innerHTML = `<div class="video-grid cols-${cols}">${cardsHtml}</div>`;

    activeVideos = $$("#stageContainer video");
    applyPlaybackRate();
    applyAudioMute();
    applyZoomPanTransform();
    updateTimecode(state.currentTime);

    activeVideos.forEach((v) => {
      v.addEventListener("loadedmetadata", () => {
        if (state.currentTime > 0 && state.currentTime < (v.duration || 999)) {
          try { v.currentTime = state.currentTime; } catch (_) {}
        }
      }, { once: true });
    });

    $$("#stageContainer .video-viewport").forEach(bindZoomPan);

    $$(".btn-set-curtain-l").forEach((b) => {
      b.addEventListener("click", () => {
        state.curtainLeft = b.dataset.mid;
        setMode("curtain");
      });
    });
    $$(".btn-set-curtain-r").forEach((b) => {
      b.addEventListener("click", () => {
        state.curtainRight = b.dataset.mid;
        setMode("curtain");
      });
    });
  }

  // ---------------- Mode 2: Curtain Split ----------------

  function renderCurtainToolbar() {
    const tb = $("#modeToolbar");
    const opts = (selected) =>
      state.manifest.methods
        .map((m) => `<option value="${m.id}" ${m.id === selected ? "selected" : ""}>${m.label}</option>`)
        .join("");

    tb.innerHTML = `
      <div class="toolbar-group">
        <span class="toolbar-label">Left</span>
        <select id="selCurtainLeft" class="compact-select">${opts(state.curtainLeft)}</select>
        <button id="btnSwapCurtain" title="Swap Left/Right (X)">⇄ Swap</button>
        <span class="toolbar-label">Right</span>
        <select id="selCurtainRight" class="compact-select">${opts(state.curtainRight)}</select>
      </div>
      <div class="toolbar-group">
        <span class="toolbar-label">Pairs</span>
        <button class="cpair-btn" data-l="model_a" data-r="model_b">Model A vs B</button>
        <button class="cpair-btn" data-l="lanczos" data-r="model_a">Lanczos vs A</button>
        <button class="cpair-btn" data-l="lanczos" data-r="model_b">Lanczos vs B</button>
      </div>
      <div class="toolbar-group">
        <span class="toolbar-label">Viewport</span>
        <button class="cfit-btn ${state.curtainFit === "fit" ? "active" : ""}" data-fit="fit">Fit Screen</button>
        <button class="cfit-btn ${state.curtainFit === "large" ? "active" : ""}" data-fit="large">Full-Width Scroll</button>
      </div>
      <div class="toolbar-group">
        <button id="btnBlinkAB" title="Blink A/B (B)">⚡ Blink A/B</button>
        ${[1, 1.5, 2, 3, 4, 6]
          .map((z) => `<button class="zoom-btn ${state.zoom === z ? "active" : ""}" data-zoom="${z}">${z}×</button>`)
          .join("")}
        <button id="btnResetZoom">Reset</button>
        <button id="btnPixelated" class="${state.pixelated ? "active" : ""}">Pixelated</button>
      </div>
    `;

    $("#selCurtainLeft").addEventListener("change", (e) => {
      state.curtainLeft = e.target.value;
      renderCurrentMode();
    });
    $("#selCurtainRight").addEventListener("change", (e) => {
      state.curtainRight = e.target.value;
      renderCurrentMode();
    });
    $("#btnSwapCurtain").addEventListener("click", () => {
      [state.curtainLeft, state.curtainRight] = [state.curtainRight, state.curtainLeft];
      renderCurrentMode();
    });
    tb.querySelectorAll(".cpair-btn").forEach((b) => {
      b.addEventListener("click", () => {
        state.curtainLeft = b.dataset.l;
        state.curtainRight = b.dataset.r;
        renderCurrentMode();
      });
    });
    tb.querySelectorAll(".cfit-btn").forEach((b) => {
      b.addEventListener("click", () => {
        state.curtainFit = b.dataset.fit;
        renderCurrentMode();
      });
    });
    $("#btnBlinkAB").addEventListener("click", () => {
      state.blinkFlip = !state.blinkFlip;
      updateCurtainDivider();
      $("#btnBlinkAB").classList.toggle("active", state.blinkFlip);
    });
    tb.querySelectorAll(".zoom-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.zoom = Number(btn.dataset.zoom);
        applyZoomPanTransform();
        const st = $("#curtainStage");
        if (st) st.classList.toggle("can-pan", state.zoom > 1);
      });
    });
    $("#btnResetZoom").addEventListener("click", resetZoomPan);
    $("#btnPixelated").addEventListener("click", () => {
      state.pixelated = !state.pixelated;
      $$(".curtain-layer video").forEach((el) => el.classList.toggle("pixelated", state.pixelated));
      $("#btnPixelated").classList.toggle("active", state.pixelated);
    });
  }

  function updateCurtainDivider() {
    const topLayer = $("#curtainTopLayer");
    const divider = $("#curtainDivider");
    if (!topLayer || !divider) return;
    if (state.blinkFlip) {
      topLayer.style.clipPath = "inset(0 0% 0 0)";
      divider.style.display = "none";
    } else {
      topLayer.style.clipPath = `inset(0 ${100 - state.curtainPos}% 0 0)`;
      divider.style.display = "block";
      divider.style.left = `${state.curtainPos}%`;
    }
  }

  function renderCurtainStage() {
    cleanupVideos();
    const c = getActiveClip();
    const mL = getMethod(state.curtainLeft);
    const mR = getMethod(state.curtainRight);
    const arCss = `${c.out_wh[0]} / ${c.out_wh[1]}`;
    const pixCls = state.pixelated ? "pixelated" : "";
    const metL = c.metrics[mL.id];
    const metR = c.metrics[mR.id];

    const isFit = state.curtainFit === "fit";
    const sc = $("#stageContainer");
    sc.classList.toggle("curtain-fit-host", isFit);

    sc.innerHTML = `
      <div class="curtain-stage-wrap ${isFit ? "fit-wrap" : ""}">
        <div class="curtain-stage ${isFit ? "fit-screen" : "large-scroll"} ${state.zoom > 1 ? "can-pan" : ""}" id="curtainStage" style="--clip-ar:${arCss}">
          <div class="curtain-layer" id="curtainBottomLayer">
            <video class="sync-zoom-target ${pixCls}" src="${c.videos[mR.id]}" crossorigin="anonymous" preload="auto" playsinline muted></video>
          </div>
          <div class="curtain-layer" id="curtainTopLayer">
            <video class="sync-zoom-target ${pixCls}" src="${c.videos[mL.id]}" crossorigin="anonymous" preload="auto" playsinline muted></video>
          </div>
          <div class="curtain-divider" id="curtainDivider">
            <div class="curtain-handle">⇄</div>
          </div>
          <div class="curtain-badge left">
            <span class="method-dot" style="background:${mL.color}"></span>
            <span>Left: ${mL.label}</span>
            <span class="card-tag">HF ${fmt(metL.hf_gain_ratio, 2, "×")}</span>
          </div>
          <div class="curtain-badge right">
            <span class="method-dot" style="background:${mR.color}"></span>
            <span>Right: ${mR.label}</span>
            <span class="card-tag">HF ${fmt(metR.hf_gain_ratio, 2, "×")}</span>
          </div>
        </div>
        <div class="meta-badge" style="align-self:center;flex-shrink:0">
          Drag white divider to wipe · Plain wheel scrolls normally · <b>Ctrl+Wheel</b> or toolbar buttons to zoom (when zoomed, drag outside divider to pan) · <span class="kbd">X</span> Swap · <span class="kbd">B</span> Blink
        </div>
      </div>
    `;

    updateCurtainDivider();
    applyZoomPanTransform();

    activeVideos = $$("#curtainStage video");
    applyPlaybackRate();
    applyAudioMute();
    updateTimecode(state.currentTime);
    activeVideos.forEach((v) => {
      v.addEventListener("loadedmetadata", () => {
        if (state.currentTime > 0 && state.currentTime < (v.duration || 999)) {
          try { v.currentTime = state.currentTime; } catch (_) {}
        }
      }, { once: true });
    });

    const stage = $("#curtainStage");
    let dragMode = null;
    let startX = 0, startY = 0, origPanX = 0, origPanY = 0;

    stage.addEventListener("contextmenu", (e) => e.preventDefault());
    stage.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.altKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.25 : 0.8;
      state.zoom = Math.max(1, Math.min(6, +(state.zoom * factor).toFixed(2)));
      applyZoomPanTransform();
      stage.classList.toggle("can-pan", state.zoom > 1);
    }, { passive: false });

    stage.addEventListener("pointerdown", (e) => {
      const rect = stage.getBoundingClientRect();
      const dividerX = rect.left + (state.curtainPos / 100) * rect.width;
      const nearDivider = Math.abs(e.clientX - dividerX) <= 24 || e.target.closest("#curtainDivider");

      if ((e.button === 2 || e.button === 1 || e.shiftKey) && state.zoom > 1) {
        dragMode = "pan";
      } else if (e.button === 0 && state.zoom > 1 && !nearDivider) {
        dragMode = "pan";
      } else if (e.button === 0) {
        dragMode = "split";
      }

      if (dragMode === "pan") {
        startX = e.clientX;
        startY = e.clientY;
        origPanX = state.panX;
        origPanY = state.panY;
        stage.classList.add("panning");
      } else if (dragMode === "split") {
        state.blinkFlip = false;
        const btnB = $("#btnBlinkAB");
        if (btnB) btnB.classList.remove("active");
        state.curtainPos = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
        updateCurtainDivider();
      }
      stage.setPointerCapture(e.pointerId);
    });

    stage.addEventListener("pointermove", (e) => {
      if (!dragMode) return;
      const rect = stage.getBoundingClientRect();
      if (dragMode === "split") {
        state.curtainPos = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
        updateCurtainDivider();
      } else if (dragMode === "pan") {
        const dxPct = ((e.clientX - startX) / Math.max(rect.width, 1)) * (100 / state.zoom);
        const dyPct = ((e.clientY - startY) / Math.max(rect.height, 1)) * (100 / state.zoom);
        state.panX = origPanX + dxPct;
        state.panY = origPanY + dyPct;
        applyZoomPanTransform();
      }
    });

    const endDrag = () => {
      dragMode = null;
      stage.classList.remove("panning");
    };
    stage.addEventListener("pointerup", endDrag);
    stage.addEventListener("pointercancel", endDrag);
    stage.addEventListener("dblclick", (e) => {
      if (e.target.closest("#curtainDivider")) return;
      if (state.zoom === 1) state.zoom = 2.5;
      else { state.zoom = 1; state.panX = 0; state.panY = 0; }
      applyZoomPanTransform();
      stage.classList.toggle("can-pan", state.zoom > 1);
    });
  }

  // ---------------- Mode 3: Live Frame Detail Loupe ----------------

  function renderLoupeToolbar() {
    const tb = $("#modeToolbar");
    tb.innerHTML = `
      <div class="toolbar-group">
        <span class="toolbar-label">Crop Window (px)</span>
        <input type="range" id="loupeSizeRange" min="96" max="480" step="16" value="${state.loupeSizePx}" style="width:130px;accent-color:#34d399" />
        <span class="meta-badge" id="loupeSizeLabel">${state.loupeSizePx}×${state.loupeSizePx}</span>
      </div>
      <div class="toolbar-group">
        <button id="btnLoupePix" class="${state.loupePixelated ? "active" : ""}" title="Nearest-neighbor sampling (no browser blur)">Pixelated</button>
        <button class="loupe-pos-btn" data-cx="0.5" data-cy="0.5">Center</button>
        <button class="loupe-pos-btn" data-cx="0.32" data-cy="0.36">Top-Left</button>
        <button class="loupe-pos-btn" data-cx="0.68" data-cy="0.36">Top-Right</button>
        <button class="loupe-pos-btn" data-cx="0.5" data-cy="0.28">Upper Subject</button>
      </div>
      <div class="toolbar-group">
        <span class="meta-badge">Use timeline above to inspect ANY frame in real time</span>
      </div>
    `;

    $("#loupeSizeRange").addEventListener("input", (e) => {
      state.loupeSizePx = Number(e.target.value);
      $("#loupeSizeLabel").textContent = `${state.loupeSizePx}×${state.loupeSizePx}`;
      drawLoupeCrops();
    });

    $("#btnLoupePix").addEventListener("click", () => {
      state.loupePixelated = !state.loupePixelated;
      $("#btnLoupePix").classList.toggle("active", state.loupePixelated);
      drawLoupeCrops();
    });

    tb.querySelectorAll(".loupe-pos-btn").forEach((b) => {
      b.addEventListener("click", () => {
        state.loupeCx = Number(b.dataset.cx);
        state.loupeCy = Number(b.dataset.cy);
        drawLoupeCrops();
      });
    });
  }

  function drawLoupeCrops() {
    const c = getActiveClip();
    const outW = c.out_wh[0];
    const outH = c.out_wh[1];

    const cropHR = Math.min(state.loupeSizePx, outW, outH);
    const half = cropHR / 2;
    const hrCx = Math.max(half, Math.min(outW - half, state.loupeCx * outW));
    const hrCy = Math.max(half, Math.min(outH - half, state.loupeCy * outH));
    const hrX = Math.round(hrCx - half);
    const hrY = Math.round(hrCy - half);

    const roiBox = $("#roiBox");
    if (roiBox) {
      roiBox.style.left = `${(hrX / outW) * 100}%`;
      roiBox.style.top = `${(hrY / outH) * 100}%`;
      roiBox.style.width = `${(cropHR / outW) * 100}%`;
      roiBox.style.height = `${(cropHR / outH) * 100}%`;
    }

    const coordInfo = $("#roiCoordInfo");
    if (coordInfo) {
      const f = Math.min(c.frames - 1, Math.max(0, Math.round((state.currentTime || 0) * 24)));
      coordInfo.textContent = `Frame f${f} · ROI (${hrX}, ${hrY}) ${cropHR}×${cropHR}px`;
    }

    // Draw reference overview canvas from Model A video
    const refVid = loupeVideos[state.loupeRefMethod];
    const refCanvas = $("#roiRefCanvas");
    if (refVid && refCanvas && refVid.readyState >= 2 && refVid.videoWidth > 0) {
      const targetW = 480;
      const targetH = Math.round((refVid.videoHeight / refVid.videoWidth) * targetW);
      if (refCanvas.width !== targetW || refCanvas.height !== targetH) {
        refCanvas.width = targetW;
        refCanvas.height = targetH;
      }
      const rctx = refCanvas.getContext("2d");
      rctx.drawImage(refVid, 0, 0, targetW, targetH);
    }

    // Draw 3 zoomed crop canvases
    state.manifest.methods.forEach((m) => {
      const canvas = document.querySelector(`canvas.crop-canvas[data-mid="${m.id}"]`);
      const vid = loupeVideos[m.id];
      if (!canvas || !vid || vid.readyState < 2 || vid.videoWidth === 0) return;

      canvas.classList.toggle("pixelated", state.loupePixelated);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const displaySize = Math.max(480, Math.round(canvas.clientWidth * dpr));
      if (canvas.width !== displaySize || canvas.height !== displaySize) {
        canvas.width = displaySize;
        canvas.height = displaySize;
      }
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = !state.loupePixelated;
      if (!state.loupePixelated) ctx.imageSmoothingQuality = "high";

      const sx = (hrX / outW) * vid.videoWidth;
      const sy = (hrY / outH) * vid.videoHeight;
      const sw = (cropHR / outW) * vid.videoWidth;
      const sh = (cropHR / outH) * vid.videoHeight;

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(vid, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    });
  }

  function renderLoupeStage() {
    cleanupVideos();
    const c = getActiveClip();

    const cropCards = state.manifest.methods
      .map((m) => {
        const met = c.metrics[m.id];
        return `
          <div class="crop-card" style="border-top:2px solid ${m.color}">
            <div class="crop-card-head">
              <div class="card-title-row">
                <span class="method-dot" style="background:${m.color}"></span>
                <span class="card-method-name">${m.label}</span>
              </div>
              <span class="card-tag">HF ${fmt(met.hf_gain_ratio, 2, "×")}</span>
            </div>
            <canvas class="crop-canvas ${state.loupePixelated ? "pixelated" : ""}" data-mid="${m.id}"></canvas>
          </div>
        `;
      })
      .join("");

    const hiddenVideosHtml = state.manifest.methods
      .map(
        (m) =>
          `<video data-mid="${m.id}" src="${c.videos[m.id]}" crossorigin="anonymous" preload="auto" playsinline muted></video>`
      )
      .join("");

    $("#stageContainer").innerHTML = `
      <div class="loupe-layout">
        <div class="loupe-top">
          <div class="roi-picker-card">
            <div class="clip-item-top">
              <strong>ROI Picker (click or drag to move region)</strong>
              <span class="card-tag">${c.out_wh[0]}×${c.out_wh[1]}</span>
            </div>
            <div class="roi-canvas-wrap" id="roiPickerWrap">
              <canvas id="roiRefCanvas" class="roi-ref-canvas" width="480" height="270"></canvas>
              <div class="roi-box" id="roiBox"></div>
            </div>
            <div class="clip-meta-small" id="roiCoordInfo">Loading original CRF16 streams...</div>
          </div>

          <div class="panel-card" style="padding:12px 14px;display:flex;flex-direction:column;gap:10px;">
            <div style="font-weight:700;font-size:13px">Per-Clip Quantitative Metrics (${c.label} · ${c.in_wh.join("×")} → ${c.out_wh.join("×")})</div>
            <div class="metrics-table-wrap">
              <table class="metrics-table">
                <thead>
                  <tr>
                    <th>Method</th>
                    <th>Resolution</th>
                    <th>HF RMS</th>
                    <th>HF Gain ↑</th>
                    <th>Luma Drift ↓</th>
                    <th>RGB L1 ↓</th>
                    <th>Temp L1</th>
                    <th>Flicker ↓</th>
                  </tr>
                </thead>
                <tbody>
                  ${state.manifest.methods
                    .map((m) => {
                      const met = c.metrics[m.id];
                      return `
                        <tr>
                          <td><span class="method-dot" style="background:${m.color};margin-right:6px"></span>${m.label}</td>
                          <td>${c.out_wh[0]}×${c.out_wh[1]}</td>
                          <td>${fmt(met.hf_sr, 5)}</td>
                          <td style="color:${m.color};font-weight:700">${fmt(met.hf_gain_ratio, 3, "×")}</td>
                          <td>${fmt(met.luma_drift_vs_lanc, 5)}</td>
                          <td>${fmt(met.rgb_l1_vs_lanc, 5)}</td>
                          <td>${fmt(met.temp_l1, 5)}</td>
                          <td>${fmt(met.temp_accel_flicker, 5)}</td>
                        </tr>
                      `;
                    })
                    .join("")}
                </tbody>
              </table>
            </div>
            <div class="clip-meta-small">
              Detail Loupe captures pixels directly from the uncompressed original CRF16 streams at any timestamp. Scrub or press <b>← / →</b> to step frame-by-frame, or press <b>Space</b> to watch zoomed textures in motion.
            </div>
          </div>
        </div>

        <div class="loupe-crops-grid">${cropCards}</div>
        <div class="hidden-video-pool" id="loupeVideoPool">${hiddenVideosHtml}</div>
      </div>
    `;

    activeVideos = $$("#loupeVideoPool video");
    loupeVideos = {};
    activeVideos.forEach((v) => {
      loupeVideos[v.dataset.mid] = v;
      v.addEventListener("loadedmetadata", () => {
        if (state.currentTime > 0 && state.currentTime < (v.duration || 999)) {
          try { v.currentTime = state.currentTime; } catch (_) {}
        }
      }, { once: true });
      v.addEventListener("loadeddata", drawLoupeCrops);
      v.addEventListener("seeked", drawLoupeCrops);
    });
    applyPlaybackRate();
    applyAudioMute();
    updateTimecode(state.currentTime);

    const wrap = $("#roiPickerWrap");
    let dragging = false;
    const setPosFromEvent = (e) => {
      const rect = wrap.getBoundingClientRect();
      state.loupeCx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(rect.width, 1)));
      state.loupeCy = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(rect.height, 1)));
      drawLoupeCrops();
    };
    wrap.addEventListener("pointerdown", (e) => {
      dragging = true;
      setPosFromEvent(e);
      wrap.setPointerCapture(e.pointerId);
    });
    wrap.addEventListener("pointermove", (e) => {
      if (dragging) setPosFromEvent(e);
    });
    wrap.addEventListener("pointerup", () => { dragging = false; });
    wrap.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.altKey) return;
      e.preventDefault();
      state.loupeSizePx = Math.max(96, Math.min(480, state.loupeSizePx + (e.deltaY > 0 ? 24 : -24)));
      const rng = $("#loupeSizeRange");
      if (rng) rng.value = String(state.loupeSizePx);
      const lbl = $("#loupeSizeLabel");
      if (lbl) lbl.textContent = `${state.loupeSizePx}×${state.loupeSizePx}`;
      drawLoupeCrops();
    }, { passive: false });
  }

  // ---------------- Mode 4: Overview & Metrics ----------------

  function renderOverviewToolbar() {
    $("#modeToolbar").innerHTML = `
      <div class="toolbar-group">
        <span class="toolbar-label">Evaluation Overview</span>
        <span class="meta-badge">20 Full-Length Multi-AR Clips · ${state.manifest.dataset.total_frames.toLocaleString()} Frames · 1.5× Scale</span>
      </div>
      <div class="toolbar-group">
        <span class="toolbar-label">Click any clip row to inspect Video / Curtain / Detail Loupe</span>
      </div>
    `;
  }

  function renderOverviewStage() {
    cleanupVideos();
    const agg = state.manifest.aggregate;

    const kpiHtml = state.manifest.methods
      .map((m) => {
        const a = agg[m.id];
        return `
          <div class="kpi-card" style="--m-color:${m.color}">
            <div class="kpi-title"><span>${m.label}</span><span class="card-tag">${m.tag}</span></div>
            <div class="kpi-big" style="color:${m.color}">${fmt(a.hf_gain_ratio, 3, "×")} <span style="font-size:11px;color:var(--text-muted);font-weight:500">HF Gain</span></div>
            <div class="kpi-rows">
              <span>HF RMS</span><b>${fmt(a.hf_sr, 5)}</b>
              <span>Luma Drift ↓</span><b>${fmt(a.luma_drift_vs_lanc, 5)}</b>
              <span>RGB L1 vs Lanczos</span><b>${fmt(a.rgb_l1_vs_lanc, 5)}</b>
              <span>Temporal L1</span><b>${fmt(a.temp_l1, 5)}</b>
              <span>Temporal Flicker ↓</span><b>${fmt(a.temp_accel_flicker, 5)}</b>
            </div>
          </div>
        `;
      })
      .join("");

    const clips = [...getFilteredClips()];
    const getSortVal = (c, k) => {
      if (k === "index") return c.index;
      if (k === "frames") return c.frames;
      if (k === "hfa") return c.metrics.model_a.hf_gain_ratio;
      if (k === "hfb") return c.metrics.model_b.hf_gain_ratio;
      if (k === "lumaa") return c.metrics.model_a.luma_drift_vs_lanc;
      if (k === "flka") return c.metrics.model_a.temp_accel_flicker;
      return c.index;
    };
    clips.sort((a, b) => (getSortVal(a, state.sortKey) - getSortVal(b, state.sortKey)) * state.sortDir);

    const rowsHtml = clips
      .map((c) => {
        const ml = c.metrics.lanczos;
        const ma = c.metrics.model_a;
        const mb = c.metrics.model_b;
        return `
          <tr>
            <td>
              ${c.storyboard_url ? `<img class="table-thumb" loading="lazy" src="${c.storyboard_url}" alt="${c.label}" />` : ""}
              <strong>${c.label}</strong>
            </td>
            <td>${c.in_wh[0]}×${c.in_wh[1]} → ${c.out_wh[0]}×${c.out_wh[1]} <span class="card-tag">${c.aspect}</span></td>
            <td>${c.frames}f (${c.dur_s}s)</td>
            <td style="color:var(--c-model-a);font-weight:700">${ma.hf_gain_ratio.toFixed(3)}×</td>
            <td style="color:var(--c-model-b);font-weight:700">${mb.hf_gain_ratio.toFixed(3)}×</td>
            <td><b style="color:var(--c-model-a)">${ma.luma_drift_vs_lanc.toFixed(4)}</b> / <span style="color:var(--c-model-b)">${mb.luma_drift_vs_lanc.toFixed(4)}</span></td>
            <td>${fmt(ml.temp_accel_flicker, 4)} / <b style="color:var(--c-model-a)">${ma.temp_accel_flicker.toFixed(4)}</b> / <span style="color:var(--c-model-b)">${mb.temp_accel_flicker.toFixed(4)}</span></td>
            <td>
              <button class="jump-btn" data-stem="${c.stem}" data-mode="grid">Grid</button>
              <button class="jump-btn" data-stem="${c.stem}" data-mode="curtain">Curtain</button>
              <button class="jump-btn" data-stem="${c.stem}" data-mode="loupe">Loupe</button>
            </td>
          </tr>
        `;
      })
      .join("");

    $("#stageContainer").innerHTML = `
      <div class="overview-wrap">
        <div class="kpi-grid">${kpiHtml}</div>

        <div class="panel-card">
          <div class="panel-card-head">
            <span>20 Test Clips Quantitative Comparison (click column headers to sort)</span>
            <span class="clip-meta-small">HF Gain: Laplacian high-frequency RMS ratio vs Lanczos 1.5× · Lower Luma Drift &amp; Flicker = steadier</span>
          </div>
          <div class="metrics-table-wrap">
            <table class="metrics-table">
              <thead>
                <tr>
                  <th data-sort="index">Clip ${state.sortKey === "index" ? (state.sortDir > 0 ? "▲" : "▼") : ""}</th>
                  <th>Resolution / AR</th>
                  <th data-sort="frames">Length ${state.sortKey === "frames" ? (state.sortDir > 0 ? "▲" : "▼") : ""}</th>
                  <th data-sort="hfa">Model A HF ↑ ${state.sortKey === "hfa" ? (state.sortDir > 0 ? "▲" : "▼") : ""}</th>
                  <th data-sort="hfb">Model B HF ↑ ${state.sortKey === "hfb" ? (state.sortDir > 0 ? "▲" : "▼") : ""}</th>
                  <th data-sort="lumaa">Luma Drift (A / B) ↓</th>
                  <th data-sort="flka">Flicker (Lanc / A / B) ↓</th>
                  <th>Inspect</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    $$("#stageContainer th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const k = th.dataset.sort;
        if (state.sortKey === k) state.sortDir *= -1;
        else {
          state.sortKey = k;
          state.sortDir = k === "index" ? 1 : -1;
        }
        renderOverviewStage();
      });
    });

    $$("#stageContainer .jump-btn").forEach((b) => {
      b.addEventListener("click", () => {
        state.activeStem = b.dataset.stem;
        state.currentTime = defaultPreviewTime(state.manifest.clips.find((x) => x.stem === b.dataset.stem));
        setMode(b.dataset.mode);
      });
    });
  }

  // ---------------- Mode Orchestration ----------------

  function renderTransportVisibility() {
    $("#transportBar").style.display = state.mode === "overview" ? "none" : "flex";
  }

  function renderCurrentMode() {
    renderHeader();
    renderSidebar();
    renderClipBar();
    renderTransportVisibility();
    updateHash();

    const sc = $("#stageContainer");
    if (sc && state.mode !== "curtain") sc.classList.remove("curtain-fit-host");

    if (state.mode === "grid") {
      renderGridToolbar();
      renderGridStage();
    } else if (state.mode === "curtain") {
      renderCurtainToolbar();
      renderCurtainStage();
    } else if (state.mode === "loupe") {
      renderLoupeToolbar();
      renderLoupeStage();
    } else {
      renderOverviewToolbar();
      renderOverviewStage();
    }
  }

  function setMode(mode) {
    state.mode = mode;
    renderCurrentMode();
    const sc = $("#stageContainer");
    if (sc) sc.scrollTop = 0;
  }

  function selectClip(stem) {
    if (state.activeStem === stem && state.mode !== "overview") return;
    state.activeStem = stem;
    state.currentTime = defaultPreviewTime(getActiveClip());
    if (state.mode === "overview") state.mode = "grid";
    renderCurrentMode();
    const sc = $("#stageContainer");
    if (sc) sc.scrollTop = 0;
    const activeEl = document.querySelector(`.clip-item[data-stem="${stem}"]`);
    if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
  }

  function stepClip(delta) {
    const clips = getFilteredClips();
    if (!clips.length) return;
    const idx = clips.findIndex((c) => c.stem === state.activeStem);
    const nextIdx = (idx + delta + clips.length) % clips.length;
    selectClip(clips[nextIdx].stem);
  }

  function openShortcutsModal() {
    $("#modalTitle").textContent = "Keyboard Shortcuts";
    $("#modalBody").innerHTML = `
      <div style="display:grid;grid-template-columns:120px 1fr;gap:8px 16px;padding:4px;min-width:340px">
        <span><span class="kbd">Space</span></span><span>Play / Pause (all streams locked in sync)</span>
        <span><span class="kbd">←</span> / <span class="kbd">→</span></span><span>Step -1 / +1 frame (24 fps)</span>
        <span><span class="kbd">Shift + ←/→</span></span><span>Step -10 / +10 frames</span>
        <span><span class="kbd">[</span> / <span class="kbd">]</span></span><span>Previous / Next clip</span>
        <span><span class="kbd">1</span> / <span class="kbd">2</span> / <span class="kbd">3</span> / <span class="kbd">4</span></span><span>Switch Grid / Curtain / Loupe / Overview</span>
        <span><span class="kbd">X</span></span><span>Swap Left / Right methods in Curtain mode</span>
        <span><span class="kbd">B</span></span><span>Blink A/B toggle in Curtain mode</span>
        <span><span class="kbd">R</span></span><span>Reset zoom &amp; pan</span>
        <span><span class="kbd">Esc</span></span><span>Close modal</span>
      </div>
    `;
    $("#modalBackdrop").classList.add("open");
  }

  function closeModal() {
    $("#modalBackdrop").classList.remove("open");
  }

  function bindGlobalEvents() {
    $$(".mode-tab").forEach((btn) => {
      btn.addEventListener("click", () => setMode(btn.dataset.mode));
    });

    $("#btnToggleSidebar").addEventListener("click", () => {
      $("#sidebar").classList.toggle("collapsed");
      setTimeout(() => { if (state.mode === "loupe") drawLoupeCrops(); }, 200);
    });

    $("#btnShortcuts").addEventListener("click", openShortcutsModal);
    $("#btnCloseModal").addEventListener("click", closeModal);
    $("#modalBackdrop").addEventListener("click", (e) => {
      if (e.target === $("#modalBackdrop")) closeModal();
    });

    $("#clipSearch").addEventListener("input", (e) => {
      state.search = e.target.value;
      renderSidebar();
      if (state.mode === "overview") renderOverviewStage();
    });

    $$("#arFilters .filter-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.arFilter = btn.dataset.ar;
        $$("#arFilters .filter-pill").forEach((b) => b.classList.toggle("active", b === btn));
        renderSidebar();
        if (state.mode === "overview") renderOverviewStage();
      });
    });

    $("#btnPrevClip").addEventListener("click", () => stepClip(-1));
    $("#btnNextClip").addEventListener("click", () => stepClip(1));

    $("#btnPlayPause").addEventListener("click", togglePlay);
    $("#btnStepBack10").addEventListener("click", () => stepFrames(-10));
    $("#btnStepBack1").addEventListener("click", () => stepFrames(-1));
    $("#btnStepFwd1").addEventListener("click", () => stepFrames(1));
    $("#btnStepFwd10").addEventListener("click", () => stepFrames(10));

    $("#scrubSlider").addEventListener("input", (e) => {
      pauseAll();
      seekAll(Number(e.target.value));
    });

    $$("#kfJumpBtns .kf-jump").forEach((b) => {
      b.addEventListener("click", () => {
        const c = getActiveClip();
        const kf = c.keyframes.find((k) => k.tag === b.dataset.kf);
        if (kf) {
          pauseAll();
          seekAll(kf.frame / 24.0 + 0.001);
        }
      });
    });

    $("#speedSelect").addEventListener("change", (e) => {
      state.speed = Number(e.target.value);
      applyPlaybackRate();
    });

    $("#btnLoop").addEventListener("click", () => {
      state.loop = !state.loop;
      $("#btnLoop").classList.toggle("active", state.loop);
      applyPlaybackRate();
    });

    $("#btnMute").addEventListener("click", () => {
      state.muted = !state.muted;
      applyAudioMute();
    });

    window.addEventListener("keydown", (e) => {
      if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
      if (e.key === "Escape") { closeModal(); return; }
      if (e.key === " " && activeVideos.length) { e.preventDefault(); togglePlay(); }
      else if (e.key === "ArrowLeft" && activeVideos.length) { e.preventDefault(); stepFrames(e.shiftKey ? -10 : -1); }
      else if (e.key === "ArrowRight" && activeVideos.length) { e.preventDefault(); stepFrames(e.shiftKey ? 10 : 1); }
      else if (e.key === "[") stepClip(-1);
      else if (e.key === "]") stepClip(1);
      else if (e.key === "1") setMode("grid");
      else if (e.key === "2") setMode("curtain");
      else if (e.key === "3") setMode("loupe");
      else if (e.key === "4") setMode("overview");
      else if ((e.key === "x" || e.key === "X") && state.mode === "curtain") {
        [state.curtainLeft, state.curtainRight] = [state.curtainRight, state.curtainLeft];
        renderCurrentMode();
      } else if ((e.key === "b" || e.key === "B") && state.mode === "curtain") {
        state.blinkFlip = !state.blinkFlip;
        updateCurtainDivider();
        const btnB = $("#btnBlinkAB");
        if (btnB) btnB.classList.toggle("active", state.blinkFlip);
      } else if (e.key === "r" || e.key === "R") {
        resetZoomPan();
      }
    });

    window.addEventListener("resize", () => {
      if (state.mode === "loupe") drawLoupeCrops();
    });
  }

  async function init() {
    try {
      const resp = await fetch("./data/manifest.json");
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      state.manifest = await resp.json();
      parseHash();
      state.currentTime = defaultPreviewTime(getActiveClip());
      bindGlobalEvents();
      renderCurrentMode();
    } catch (err) {
      $("#stageContainer").innerHTML = `<div style="padding:24px;color:#f87171">Failed to load manifest: ${err}</div>`;
    }
  }

  init();
})();

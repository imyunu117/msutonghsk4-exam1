(() => {
  const state = {
    exam: null,
    studentName: "",
    studentClass: "",
    studentNote: "",
    currentPartIdx: 0,
    startedAtMs: null,
    totalSeconds: 0,
    totalTimerInterval: null,

    // Prep / Answer countdown timer in HUD
    stageTimerInterval: null,
    stageSecondsLeft: 0,
    stageLabel: "Sẵn sàng",
    stageRunning: false,

    // Per-part prep timers & notes
    partNotes: {},
    partPrepLeft: {},
    playCounts: {},

    // Recordings per questionId: { blob, url, mime, seconds }
    recordings: {},

    // Active MediaRecorder
    activeRecorder: null,
    activeRecQid: null,
    activeStream: null,
    activeAudioCtx: null,
    activeMeterRaf: null,
    activeRecTimer: null,
    activeRecSeconds: 0,
  };

  const $ = (sel) => document.querySelector(sel);

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function pickSupportedMime() {
    if (typeof MediaRecorder === "undefined") return "";
    const candidates = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/mp4",
      "audio/ogg;codecs=opus",
      "audio/ogg",
    ];
    for (const c of candidates) {
      if (MediaRecorder.isTypeSupported(c)) return c;
    }
    return "";
  }

  function pauseAllAudio(exceptEl = null) {
    document.querySelectorAll("audio").forEach((el) => {
      if (el !== exceptEl && !el.paused) {
        el.pause();
      }
    });
  }

  // Khởi tạo dữ liệu đề thi
  async function init() {
    try {
      const res = await fetch("/api/exam");
      if (!res.ok) throw new Error("Không tải được đề thi");
      state.exam = await res.json();
      $("#exam-title").textContent = state.exam.title;
      $("#exam-subtitle").textContent = state.exam.subtitle;
      if (state.exam.intro_audio) {
        $("#intro-audio").src = state.exam.intro_audio;
      }
      if (state.exam.outro_audio) {
        $("#outro-audio").src = state.exam.outro_audio;
      }
      state.exam.parts.forEach((p) => {
        if (p.prep_seconds > 0) {
          state.partPrepLeft[p.id] = p.prep_seconds;
        }
      });
    } catch (err) {
      $("#login-error").textContent = "Lỗi kết nối máy chủ: " + err.message;
      $("#login-error").classList.remove("hidden");
    }
  }

  // Kiểm tra micro trước khi vào thi
  $("#btn-mic-test").addEventListener("click", async () => {
    const btn = $("#btn-mic-test");
    const status = $("#mic-test-status");
    const meter = $("#mic-test-meter");
    const playback = $("#mic-test-playback");

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      status.textContent = "Trình duyệt không hỗ trợ ghi âm (hãy dùng Chrome/Safari/Edge bản mới).";
      return;
    }

    btn.disabled = true;
    playback.classList.add("hidden");
    status.textContent = "Đang xin quyền micro & thu thử 3 giây... Hãy nói thử!";

    let stream;
    let ctx;
    let rafId;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickSupportedMime();
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      const chunks = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const dataArr = new Uint8Array(analyser.frequencyBinCount);

      const draw = () => {
        analyser.getByteTimeDomainData(dataArr);
        let maxDev = 0;
        for (let i = 0; i < dataArr.length; i++) {
          const v = Math.abs(dataArr[i] - 128);
          if (v > maxDev) maxDev = v;
        }
        meter.style.width = Math.min(100, Math.round((maxDev / 64) * 100)) + "%";
        rafId = requestAnimationFrame(draw);
      };
      draw();

      recorder.onstop = () => {
        cancelAnimationFrame(rafId);
        meter.style.width = "0%";
        stream.getTracks().forEach((t) => t.stop());
        if (ctx) ctx.close().catch(() => {});

        const blob = new Blob(chunks, { type: recorder.mimeType || mime || "audio/webm" });
        playback.src = URL.createObjectURL(blob);
        playback.classList.remove("hidden");
        status.textContent = "✓ Micro hoạt động tốt! Nhấn Play bên dưới để nghe lại giọng thử.";
        btn.disabled = false;
      };

      recorder.start();
      setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
      }, 3200);
    } catch (err) {
      if (rafId) cancelAnimationFrame(rafId);
      if (stream) stream.getTracks().forEach((t) => t.stop());
      if (ctx) ctx.close().catch(() => {});
      status.textContent = "Không truy cập được micro: " + err.message;
      btn.disabled = false;
    }
  });

  // Đăng nhập thông tin & Bắt đầu làm bài
  $("#login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("#student-name").value.trim();
    const sclass = $("#student-class").value.trim();
    const note = $("#student-note").value.trim();
    const errEl = $("#login-error");

    if (!name || !sclass) {
      errEl.textContent = "Vui lòng nhập đầy đủ Họ tên và Lớp.";
      errEl.classList.remove("hidden");
      return;
    }
    if (!state.exam) {
      errEl.textContent = "Đề thi chưa sẵn sàng, vui lòng tải lại trang.";
      errEl.classList.remove("hidden");
      return;
    }

    errEl.classList.add("hidden");
    state.studentName = name;
    state.studentClass = sclass;
    state.studentNote = note;
    state.startedAtMs = Date.now();

    $("#hud-student-info").textContent = `${name} · Lớp ${sclass}`;
    $("#screen-login").classList.add("hidden");
    $("#screen-exam").classList.remove("hidden");

    startTotalTimer();
    renderExamPart(0);
  });

  function startTotalTimer() {
    clearInterval(state.totalTimerInterval);
    state.totalTimerInterval = setInterval(() => {
      state.totalSeconds = Math.floor((Date.now() - state.startedAtMs) / 1000);
      $("#total-timer").textContent = formatTime(state.totalSeconds);
    }, 500);
  }

  function setStageCountdown(label, seconds, autoStart = false, onDone = null) {
    clearInterval(state.stageTimerInterval);
    state.stageLabel = label;
    state.stageSecondsLeft = seconds;
    state.stageRunning = autoStart;
    updateStageTimerUI();

    if (autoStart) {
      state.stageTimerInterval = setInterval(() => {
        if (state.stageSecondsLeft > 0) {
          state.stageSecondsLeft--;
          updateStageTimerUI();
        } else {
          clearInterval(state.stageTimerInterval);
          state.stageRunning = false;
          if (onDone) onDone();
        }
      }, 1000);
    }
  }

  function updateStageTimerUI() {
    $("#stage-timer-label").textContent = state.stageLabel;
    $("#stage-timer").textContent = formatTime(state.stageSecondsLeft);
    const box = $("#stage-timer-box");
    if (state.stageRunning && state.stageSecondsLeft <= 10) {
      box.classList.add("urgent");
    } else {
      box.classList.remove("urgent");
    }
  }

  function updateProgressHUD() {
    const totalQ = state.exam.total_questions;
    const doneQ = Object.keys(state.recordings).length;
    $("#hud-progress-badge").textContent = `Đã ghi âm: ${doneQ}/${totalQ} câu`;

    // Render part tabs
    const partTabs = $("#part-tabs");
    partTabs.innerHTML = "";
    state.exam.parts.forEach((part, idx) => {
      const allDone = part.questions.every((q) => Boolean(state.recordings[q.id]));
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `part-tab ${idx === state.currentPartIdx ? "active" : ""} ${allDone ? "done" : ""}`;
      btn.innerHTML = `<span class="dot"></span> Phần ${part.part_number}`;
      btn.addEventListener("click", () => switchPart(idx));
      partTabs.appendChild(btn);
    });

    // Render question pills
    const qPills = $("#question-pills");
    qPills.innerHTML = "";
    state.exam.parts.forEach((part, pIdx) => {
      part.questions.forEach((q) => {
        const isDone = Boolean(state.recordings[q.id]);
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = `part-tab ${pIdx === state.currentPartIdx ? "" : ""} ${isDone ? "done" : ""}`;
        pill.style.padding = "5px 10px";
        pill.style.fontSize = "12.5px";
        pill.innerHTML = `<span class="dot"></span> Câu ${q.number}${isDone ? " ✓" : ""}`;
        pill.addEventListener("click", () => {
          if (state.currentPartIdx !== pIdx) {
            switchPart(pIdx, q.id);
          } else {
            const el = document.getElementById(`question-card-${q.id}`);
            if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        });
        qPills.appendChild(pill);
      });
    });
  }

  function switchPart(idx, scrollToQid = null) {
    if (state.activeRecorder && state.activeRecorder.state === "recording") {
      alert("Bạn đang ghi âm dở! Vui lòng bấm 'Dừng ghi âm' trước khi chuyển phần.");
      return;
    }
    pauseAllAudio();
    renderExamPart(idx, scrollToQid);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function renderExamPart(partIdx, scrollToQid = null) {
    state.currentPartIdx = partIdx;
    const part = state.exam.parts[partIdx];
    const container = $("#part-container");
    container.innerHTML = "";

    // Card header của Phần
    const partCard = document.createElement("div");
    partCard.className = "card";

    let prepBlockHtml = "";
    if (part.prep_seconds > 0) {
      const left = state.partPrepLeft[part.id] ?? part.prep_seconds;
      prepBlockHtml = `
        <div class="alert alert-warn" style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap;">
          <div>
            <strong>⏳ Thời gian chuẩn bị Phần ${part.part_number}:</strong>
            <span>Tối đa ${Math.round(part.prep_seconds / 60)} phút (${formatTime(left)} còn lại)</span>
          </div>
          <div style="display:flex; gap:8px; align-items:center;">
            <button type="button" id="btn-start-prep" class="btn btn-sm btn-primary">▶ Bắt đầu tính giờ chuẩn bị</button>
            <button type="button" id="btn-reset-prep" class="btn btn-sm">↺ Đặt lại</button>
          </div>
        </div>
      `;
    }

    let notesHtml = "";
    if (part.allow_notes) {
      const savedNote = state.partNotes[part.id] || "";
      notesHtml = `
        <div class="field" style="margin-top:14px;">
          <label for="part-notes-${part.id}">📝 Giấy nháp / Lập dàn ý (<span class="zh">写提纲</span>) cho Phần ${part.part_number}</label>
          <textarea id="part-notes-${part.id}" placeholder="${part.notes_placeholder || "Ghi chú từ khóa..." }">${escapeHtml(savedNote)}</textarea>
        </div>
      `;
    }

    partCard.innerHTML = `
      <div class="card-header">
        <div>
          <span class="badge badge-red">${part.title}</span>
          <h2 class="h1 zh" style="margin-top:8px;">${part.subtitle}</h2>
          <p class="muted" style="margin:0;">${part.instruction_vi}</p>
        </div>
      </div>

      <div class="audio-panel">
        <div class="audio-panel-head">
          <strong>🔊 ${part.intro_audio_label}</strong>
          <span class="muted">File hướng dẫn phần ${part.part_number}</span>
        </div>
        <audio id="part-intro-audio" controls preload="metadata" src="${part.intro_audio}"></audio>
      </div>

      ${prepBlockHtml}
      ${notesHtml}
    `;

    container.appendChild(partCard);

    // Gắn sự kiện cho nháp và đồng hồ chuẩn bị
    if (part.allow_notes) {
      const ta = document.getElementById(`part-notes-${part.id}`);
      ta.addEventListener("input", () => {
        state.partNotes[part.id] = ta.value;
      });
    }

    if (part.prep_seconds > 0) {
      const left = state.partPrepLeft[part.id] ?? part.prep_seconds;
      setStageCountdown(`Chuẩn bị Phần ${part.part_number}`, left, false);

      $("#btn-start-prep").addEventListener("click", () => {
        const curLeft = state.partPrepLeft[part.id] ?? part.prep_seconds;
        setStageCountdown(`Chuẩn bị Phần ${part.part_number}`, curLeft, true, () => {
          alert(`Đã hết thời gian chuẩn bị cho Phần ${part.part_number}! Mời bạn nghe hiệu lệnh và bắt đầu ghi âm trả lời.`);
        });
        // Sync back into partPrepLeft every second
        const syncId = setInterval(() => {
          if (!state.stageRunning || state.currentPartIdx !== partIdx) {
            clearInterval(syncId);
            return;
          }
          state.partPrepLeft[part.id] = state.stageSecondsLeft;
        }, 500);
      });

      $("#btn-reset-prep").addEventListener("click", () => {
        state.partPrepLeft[part.id] = part.prep_seconds;
        setStageCountdown(`Chuẩn bị Phần ${part.part_number}`, part.prep_seconds, false);
      });
    } else {
      setStageCountdown("Trả lời Phần 1", part.questions[0].answer_seconds, false);
    }

    // Render từng câu trong Phần
    part.questions.forEach((q) => {
      const qCard = buildQuestionCard(q);
      partCard.appendChild(qCard);
    });

    // Chặn phát nhiều audio cùng lúc
    partCard.querySelectorAll("audio").forEach((aud) => {
      aud.addEventListener("play", () => pauseAllAudio(aud));
    });

    // Nút điều hướng Phần trước / sau
    $("#btn-prev-part").disabled = partIdx === 0;
    const isLast = partIdx === state.exam.parts.length - 1;
    $("#btn-next-part").classList.toggle("hidden", isLast);
    $("#btn-submit-bottom").classList.toggle("hidden", !isLast);

    updateProgressHUD();

    if (scrollToQid) {
      const target = document.getElementById(`question-card-${scrollToQid}`);
      if (target) setTimeout(() => target.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    }
  }

  function buildQuestionCard(q) {
    const card = document.createElement("div");
    card.className = "question-card";
    card.id = `question-card-${q.id}`;

    const playCnt = state.playCounts[q.id] || 0;
    const rec = state.recordings[q.id];

    let imagesHtml = "";
    if (q.images && q.images.length > 0) {
      imagesHtml = `
        <div class="pic-grid">
          ${q.images
            .map(
              (img) => `
            <div class="pic-item" data-img-url="${img.url}" data-img-label="${escapeHtml(img.label)}">
              <img src="${img.url}" alt="${escapeHtml(img.label)}" />
              <div class="pic-caption">${escapeHtml(img.label)} (Bấm để phóng to)</div>
            </div>
          `
            )
            .join("")}
        </div>
      `;
    }

    card.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
        <div>
          <span class="q-badge">${q.title}</span>
          <span class="muted" style="margin-left:8px;">Thời gian trả lời gợi ý: <strong>${formatTime(q.answer_seconds)}</strong></span>
        </div>
        <span class="badge ${rec ? "badge-done" : "badge-pending"}" id="q-status-${q.id}">
          ${rec ? `✓ Đã ghi âm (${formatTime(rec.seconds)})` : "Chưa ghi âm"}
        </span>
      </div>

      <div class="prompt-zh-box zh">${escapeHtml(q.prompt_zh)}</div>
      <p class="muted" style="margin:6px 0 10px;">${escapeHtml(q.prompt_vi)}</p>

      ${imagesHtml}

      <div class="audio-panel">
        <div class="audio-panel-head">
          <strong>🎧 ${escapeHtml(q.audio_label || "File nghe đề bài")}</strong>
          <span class="muted" id="play-count-${q.id}">Đã nghe: ${playCnt} lần</span>
        </div>
        <audio id="q-audio-${q.id}" controls preload="metadata" src="${q.audio}"></audio>
      </div>

      <div class="recorder-box ${rec ? "recorded" : ""}" id="rec-box-${q.id}">
        <div class="rec-controls">
          <button type="button" class="btn btn-primary" id="btn-rec-start-${q.id}">
            ${rec ? "🔄 Ghi âm lại" : "🎙️ Bắt đầu ghi âm trả lời"}
          </button>
          <button type="button" class="btn btn-danger hidden" id="btn-rec-stop-${q.id}">
            ⏹ Dừng ghi âm
          </button>
          <div class="rec-indicator hidden" id="rec-indicator-${q.id}">
            <span class="rec-dot"></span>
            <span>Đang ghi âm: <span id="rec-time-${q.id}">00:00</span> / ${formatTime(q.answer_seconds)}</span>
          </div>
          <div class="meter-wrap hidden" id="rec-meter-wrap-${q.id}">
            <div class="meter-bar" id="rec-meter-${q.id}"></div>
          </div>
        </div>

        <div id="rec-playback-wrap-${q.id}" class="${rec ? "" : "hidden"}" style="margin-top:12px;">
          <div class="muted" style="margin-bottom:6px; font-weight:600;">▶ Nghe lại bài trả lời của bạn:</div>
          <audio id="rec-playback-${q.id}" controls src="${rec ? rec.url : ""}" style="width:100%; height:40px;"></audio>
        </div>
      </div>
    `;

    // Phóng to ảnh
    card.querySelectorAll(".pic-item").forEach((el) => {
      el.addEventListener("click", () => {
        $("#img-modal-src").src = el.dataset.imgUrl;
        $("#img-modal-caption").textContent = el.dataset.imgLabel;
        $("#img-modal").classList.add("open");
      });
    });

    // Đếm số lần nghe đề
    const qAudio = card.querySelector(`#q-audio-${q.id}`);
    let countedThisPlay = false;
    qAudio.addEventListener("play", () => {
      if (!countedThisPlay) {
        countedThisPlay = true;
        state.playCounts[q.id] = (state.playCounts[q.id] || 0) + 1;
        card.querySelector(`#play-count-${q.id}`).textContent = `Đã nghe: ${state.playCounts[q.id]} lần`;
      }
    });
    qAudio.addEventListener("ended", () => {
      countedThisPlay = false;
    });

    // Ghi âm
    card.querySelector(`#btn-rec-start-${q.id}`).addEventListener("click", () => startRecording(q));
    card.querySelector(`#btn-rec-stop-${q.id}`).addEventListener("click", () => stopRecording());

    return card;
  }

  async function startRecording(q) {
    if (state.activeRecorder && state.activeRecorder.state === "recording") {
      alert("Vui lòng dừng bản ghi âm hiện tại trước khi ghi câu khác.");
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert("Trình duyệt không hỗ trợ ghi âm micro.");
      return;
    }

    pauseAllAudio();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickSupportedMime();
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      const chunks = [];

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      state.activeRecorder = recorder;
      state.activeRecQid = q.id;
      state.activeStream = stream;
      state.activeRecSeconds = 0;

      // Setup meter
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      state.activeAudioCtx = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const dataArr = new Uint8Array(analyser.frequencyBinCount);

      const meterBar = document.getElementById(`rec-meter-${q.id}`);
      const drawMeter = () => {
        if (!state.activeRecorder || state.activeRecorder.state !== "recording") return;
        analyser.getByteTimeDomainData(dataArr);
        let maxDev = 0;
        for (let i = 0; i < dataArr.length; i++) {
          const v = Math.abs(dataArr[i] - 128);
          if (v > maxDev) maxDev = v;
        }
        if (meterBar) {
          meterBar.style.width = Math.min(100, Math.round((maxDev / 64) * 100)) + "%";
        }
        state.activeMeterRaf = requestAnimationFrame(drawMeter);
      };
      drawMeter();

      // UI state
      const box = document.getElementById(`rec-box-${q.id}`);
      box.classList.remove("recorded");
      box.classList.add("recording");
      document.getElementById(`btn-rec-start-${q.id}`).classList.add("hidden");
      document.getElementById(`btn-rec-stop-${q.id}`).classList.remove("hidden");
      document.getElementById(`rec-indicator-${q.id}`).classList.remove("hidden");
      document.getElementById(`rec-meter-wrap-${q.id}`).classList.remove("hidden");
      document.getElementById(`rec-time-${q.id}`).textContent = "00:00";

      // Bật đồng hồ đếm ngược trên HUD cho câu đang nói
      setStageCountdown(`Đang trả lời Câu ${q.number}`, q.answer_seconds, true);

      clearInterval(state.activeRecTimer);
      state.activeRecTimer = setInterval(() => {
        state.activeRecSeconds++;
        const timeEl = document.getElementById(`rec-time-${q.id}`);
        if (timeEl) timeEl.textContent = formatTime(state.activeRecSeconds);
      }, 1000);

      recorder.onstop = () => {
        cleanupRecordingMedia();
        const usedMime = recorder.mimeType || mime || "audio/webm";
        const blob = new Blob(chunks, { type: usedMime });
        if (state.recordings[q.id]?.url) {
          URL.revokeObjectURL(state.recordings[q.id].url);
        }
        const url = URL.createObjectURL(blob);
        state.recordings[q.id] = {
          blob,
          url,
          mime: usedMime,
          seconds: Math.max(1, state.activeRecSeconds),
        };

        // Cập nhật UI câu vừa ghi
        const b = document.getElementById(`rec-box-${q.id}`);
        if (b) {
          b.classList.remove("recording");
          b.classList.add("recorded");
          document.getElementById(`btn-rec-start-${q.id}`).textContent = "🔄 Ghi âm lại";
          document.getElementById(`btn-rec-start-${q.id}`).classList.remove("hidden");
          document.getElementById(`btn-rec-stop-${q.id}`).classList.add("hidden");
          document.getElementById(`rec-indicator-${q.id}`).classList.add("hidden");
          document.getElementById(`rec-meter-wrap-${q.id}`).classList.add("hidden");
          const pbWrap = document.getElementById(`rec-playback-wrap-${q.id}`);
          const pb = document.getElementById(`rec-playback-${q.id}`);
          pb.src = url;
          pbWrap.classList.remove("hidden");

          const badge = document.getElementById(`q-status-${q.id}`);
          badge.className = "badge badge-done";
          badge.textContent = `✓ Đã ghi âm (${formatTime(state.recordings[q.id].seconds)})`;
        }
        clearInterval(state.stageTimerInterval);
        state.stageRunning = false;
        updateProgressHUD();
      };

      recorder.start(250);
    } catch (err) {
      cleanupRecordingMedia();
      alert("Không thể ghi âm: " + err.message);
    }
  }

  function stopRecording() {
    if (state.activeRecorder && state.activeRecorder.state === "recording") {
      state.activeRecorder.stop();
    }
  }

  function cleanupRecordingMedia() {
    clearInterval(state.activeRecTimer);
    if (state.activeMeterRaf) cancelAnimationFrame(state.activeMeterRaf);
    if (state.activeStream) {
      state.activeStream.getTracks().forEach((t) => t.stop());
      state.activeStream = null;
    }
    if (state.activeAudioCtx) {
      state.activeAudioCtx.close().catch(() => {});
      state.activeAudioCtx = null;
    }
    state.activeRecorder = null;
    state.activeRecQid = null;
  }

  // Nút chuyển phần
  $("#btn-prev-part").addEventListener("click", () => {
    if (state.currentPartIdx > 0) switchPart(state.currentPartIdx - 1);
  });
  $("#btn-next-part").addEventListener("click", () => {
    if (state.currentPartIdx < state.exam.parts.length - 1) switchPart(state.currentPartIdx + 1);
  });

  // Mở modal nộp bài
  function openSubmitModal() {
    if (state.activeRecorder && state.activeRecorder.state === "recording") {
      alert("Bạn đang ghi âm dở! Hãy bấm 'Dừng ghi âm' trước khi nộp bài.");
      return;
    }
    pauseAllAudio();

    const missing = [];
    const done = [];
    state.exam.parts.forEach((p) => {
      p.questions.forEach((q) => {
        if (state.recordings[q.id]) {
          done.push(`Câu ${q.number} (${formatTime(state.recordings[q.id].seconds)})`);
        } else {
          missing.push(`Câu ${q.number}`);
        }
      });
    });

    let html = `
      <p style="margin:0 0 8px;"><strong>Học viên:</strong> ${escapeHtml(state.studentName)} · <strong>Lớp:</strong> ${escapeHtml(state.studentClass)}</p>
      <p style="margin:0 0 8px;"><strong>Đã ghi âm:</strong> ${done.length}/${state.exam.total_questions} câu</p>
    `;
    if (missing.length > 0) {
      html += `<div class="alert alert-warn">⚠️ Bạn vẫn chưa ghi âm: <strong>${missing.join(", ")}</strong>. Bạn có thể quay lại để ghi âm thêm hoặc nộp ngay.</div>`;
    } else {
      html += `<div class="alert alert-success">✓ Tuyệt vời! Bạn đã ghi âm đầy đủ tất cả ${state.exam.total_questions} câu hỏi.</div>`;
    }

    $("#submit-summary").innerHTML = html;
    $("#submit-error").classList.add("hidden");
    $("#upload-progress-wrap").classList.add("hidden");
    $("#btn-confirm-submit").disabled = false;
    $("#btn-cancel-submit").disabled = false;
    $("#submit-modal").classList.add("open");
  }

  $("#btn-submit-top").addEventListener("click", openSubmitModal);
  $("#btn-submit-bottom").addEventListener("click", openSubmitModal);
  $("#btn-cancel-submit").addEventListener("click", () => $("#submit-modal").classList.remove("open"));

  // Xác nhận tải audio & nộp bài
  $("#btn-confirm-submit").addEventListener("click", async () => {
    const confirmBtn = $("#btn-confirm-submit");
    const cancelBtn = $("#btn-cancel-submit");
    const errEl = $("#submit-error");
    const progWrap = $("#upload-progress-wrap");
    const progBar = $("#upload-progress-bar");
    const progText = $("#upload-progress-text");

    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    errEl.classList.add("hidden");
    progWrap.classList.remove("hidden");
    progBar.style.width = "5%";

    try {
      const allQuestions = state.exam.parts.flatMap((p) => p.questions);
      const recordedQ = allQuestions.filter((q) => Boolean(state.recordings[q.id]));
      const answersPayload = [];

      let completed = 0;
      for (const q of allQuestions) {
        const rec = state.recordings[q.id];
        if (rec) {
          progText.textContent = `Đang tải lên ghi âm Câu ${q.number}... (${completed + 1}/${recordedQ.length})`;
          const upRes = await fetch(`/api/recordings?question_id=${encodeURIComponent(q.id)}`, {
            method: "POST",
            headers: { "Content-Type": rec.mime || "audio/webm" },
            body: rec.blob,
          });
          if (!upRes.ok) {
            const eData = await upRes.json().catch(() => ({}));
            throw new Error(eData.error || `Lỗi tải lên Câu ${q.number}`);
          }
          const upJson = await upRes.json();
          completed++;
          progBar.style.width = Math.round((completed / Math.max(1, recordedQ.length)) * 85) + "%";
          answersPayload.push({
            question_id: q.id,
            file_id: upJson.file_id,
            mime: upJson.mime,
            recording_seconds: rec.seconds,
            play_count: state.playCounts[q.id] || 0,
          });
        } else {
          answersPayload.push({
            question_id: q.id,
            file_id: "",
            mime: "",
            recording_seconds: 0,
            play_count: state.playCounts[q.id] || 0,
          });
        }
      }

      progText.textContent = "Đang hoàn tất hồ sơ bài thi...";
      progBar.style.width = "95%";

      const subRes = await fetch("/api/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          student_name: state.studentName,
          student_class: state.studentClass,
          student_note: state.studentNote,
          duration_seconds: state.totalSeconds,
          part_notes: state.partNotes,
          answers: answersPayload,
        }),
      });
      if (!subRes.ok) {
        const eData = await subRes.json().catch(() => ({}));
        throw new Error(eData.error || "Không thể nộp bài");
      }
      const result = await subRes.json();
      progBar.style.width = "100%";

      clearInterval(state.totalTimerInterval);
      clearInterval(state.stageTimerInterval);

      $("#submit-modal").classList.remove("open");
      $("#screen-exam").classList.add("hidden");
      $("#screen-done").classList.remove("hidden");

      $("#done-code").textContent = result.code;
      $("#done-name").textContent = result.student_name;
      $("#done-class").textContent = result.student_class;
      $("#done-time").textContent = result.submitted_at;
      $("#done-duration").textContent = formatTime(state.totalSeconds);
      $("#done-results-link").href = `/results?code=${encodeURIComponent(result.code)}`;

      // Phát nhẹ file kết thúc nếu trình duyệt cho phép
      const outro = $("#outro-audio");
      outro.play().catch(() => {});
    } catch (err) {
      errEl.textContent = "Nộp bài thất bại: " + err.message;
      errEl.classList.remove("hidden");
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
    }
  });

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  init();
})();

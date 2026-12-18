(() => {
  const state = {
    exam: null,
    timeline: null,
    activeCueIdx: -1,
    changingCue: false,
    studentName: "",
    studentClass: "",
    studentNote: "",
    currentPartIdx: 0,
    lastAudioTime: 0,
    totalSeconds: 0,
    cueInterval: null,

    // Prep / Answer countdown timer in HUD
    stageSecondsLeft: 0,
    stageLabel: "Sẵn sàng",
    stageRunning: false,

    // Per-part notes
    partNotes: {},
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
      const timelineRes = await fetch(state.exam.continuous_timeline);
      if (!timelineRes.ok) throw new Error("Không tải được mốc thời gian file nghe");
      state.timeline = await timelineRes.json();
      $("#exam-audio").src = state.exam.continuous_audio;
      $("#exam-title").textContent = state.exam.title;
      $("#exam-subtitle").textContent = state.exam.subtitle;
      if (state.exam.outro_audio) {
        $("#outro-audio").src = state.exam.outro_audio;
      }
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
  $("#login-form").addEventListener("submit", async (e) => {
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
    if (!state.exam || !state.timeline) {
      errEl.textContent = "Đề thi chưa sẵn sàng, vui lòng tải lại trang.";
      errEl.classList.remove("hidden");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
    } catch (err) {
      errEl.textContent = "Cần cấp quyền micro trước khi bắt đầu: " + err.message;
      errEl.classList.remove("hidden");
      return;
    }

    errEl.classList.add("hidden");
    state.studentName = name;
    state.studentClass = sclass;
    state.studentNote = note;
    $("#hud-student-info").textContent = `${name} · Lớp ${sclass}`;
    $("#screen-login").classList.add("hidden");
    $("#screen-exam").classList.remove("hidden");
    $("#screen-exam").classList.add("auto-flow");

    renderExamPart(0);
    syncTimeline();
    state.cueInterval = setInterval(syncTimeline, 100);
    $("#exam-audio").play().catch(showResumeButton);
  });

  $("#exam-audio").addEventListener("timeupdate", syncTimeline);
  $("#exam-audio").addEventListener("ended", async () => {
    clearInterval(state.cueInterval);
    state.totalSeconds = Math.round($("#exam-audio").duration);
    $("#total-timer").textContent = formatTime(state.totalSeconds);
    await stopRecording();
    openSubmitModal();
    $("#btn-confirm-submit").click();
  });
  $("#btn-resume-audio").addEventListener("click", () => {
    $("#btn-resume-audio").classList.add("hidden");
    if (state.timeline[state.activeCueIdx]?.kind === "answer" && !state.activeRecorder) {
      syncTimeline({ retryRecording: true });
    } else {
      $("#exam-audio").play().catch(showResumeButton);
    }
  });

  function showResumeButton() {
    $("#btn-resume-audio").classList.remove("hidden");
  }

  async function syncTimeline({ retryRecording = false } = {}) {
    if (state.changingCue || !state.timeline) return;
    const audio = $("#exam-audio");
    // Trình duyệt có thể làm tròn thời gian về trước ranh giới vừa qua.
    // Chỉ tiến sang mốc mới, không tua file hoặc mở lại câu đã ghi.
    const now = Math.max(audio.currentTime, state.lastAudioTime);
    state.lastAudioTime = now;
    state.totalSeconds = Math.floor(now);
    $("#total-timer").textContent = formatTime(state.totalSeconds);
    const idx = state.timeline.findIndex((cue) => now >= cue.start && now < cue.end);
    if (idx < 0) return;
    const cue = state.timeline[idx];

    if (idx !== state.activeCueIdx || retryRecording) {
      state.changingCue = true;
      const previous = retryRecording ? null : state.timeline[state.activeCueIdx];
      if (previous?.kind === "answer") {
        audio.pause();
        await stopRecording();
      }
      state.activeCueIdx = idx;
      if (cue.part && state.currentPartIdx !== cue.part - 1) renderExamPart(cue.part - 1);
      if (cue.kind === "question_audio") {
        const qid = `q${cue.question}`;
        state.playCounts[qid] = (state.playCounts[qid] || 0) + 1;
      }
      if (cue.kind === "answer") {
        audio.pause();
        const q = state.exam.parts[cue.part - 1].questions.find((item) => item.number === cue.question);
        if (await startRecording(q)) {
          audio.play().catch(showResumeButton);
        } else {
          showResumeButton();
        }
      } else if (previous?.kind === "answer") {
        audio.play().catch(showResumeButton);
      }
      const label = cue.kind === "intro" ? "Lời giới thiệu"
        : cue.kind === "part_intro" ? `Hướng dẫn Phần ${cue.part}`
        : cue.kind === "prep" ? `Chuẩn bị Phần ${cue.part}`
        : cue.kind === "question_audio" ? `Nghe Câu ${cue.question}`
        : cue.kind === "answer" ? `Đang trả lời Câu ${cue.question}` : "Lời kết";
      state.stageLabel = label;
      $("#audio-stage-title").textContent = `🔊 ${label}`;
      document.querySelectorAll(".question-card").forEach((card) => {
        card.classList.toggle("active-question", cue.question > 0 && card.id === `question-card-q${cue.question}`);
      });
      state.changingCue = false;
    }
    state.stageSecondsLeft = Math.max(0, Math.ceil(cue.end - now));
    state.stageRunning = cue.kind === "prep" || cue.kind === "answer";
    updateStageTimerUI();
    const explanationKey = cue.kind === "intro" ? "intro"
      : cue.kind === "part_intro" ? `part${cue.part}_intro`
      : cue.kind === "prep" ? `prep${cue.part}`
      : cue.kind === "answer" ? "answer"
      : cue.kind === "question_audio" && cue.question === 3 ? "part2_answer"
      : cue.kind === "question_audio" && cue.question >= 4 ? `q${cue.question}_answer`
      : cue.kind === "outro" ? "outro" : "";
    const lines = state.exam.explanations_vi[explanationKey] || [];
    const spokenSeconds = now - cue.start;
    const line = [...lines].reverse().find((item) => spokenSeconds >= item.at) || lines[0];
    $("#audio-explanation").textContent = line?.text || "";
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
      btn.disabled = true;
      partTabs.appendChild(btn);
    });

    // Render question pills
    const qPills = $("#question-pills");
    qPills.innerHTML = "";
    state.exam.parts.forEach((part) => {
      part.questions.forEach((q) => {
        const isDone = Boolean(state.recordings[q.id]);
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = `part-tab ${isDone ? "done" : ""}`;
        pill.style.padding = "5px 10px";
        pill.style.fontSize = "12.5px";
        pill.innerHTML = `<span class="dot"></span> Câu ${q.number}${isDone ? " ✓" : ""}`;
        pill.disabled = true;
        qPills.appendChild(pill);
      });
    });
  }

  function renderExamPart(partIdx) {
    state.currentPartIdx = partIdx;
    const part = state.exam.parts[partIdx];
    const container = $("#part-container");
    container.innerHTML = "";

    // Card header của Phần
    const partCard = document.createElement("div");
    partCard.className = "card";

    let prepBlockHtml = "";
    if (part.prep_seconds > 0) {
      prepBlockHtml = `
        <div class="alert alert-warn">
          <strong>⏳ Thời gian chuẩn bị Phần ${part.part_number}:</strong>
          <span>${Math.round(part.prep_seconds / 60)} phút. Đồng hồ tự chạy sau lời hướng dẫn.</span>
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

      ${prepBlockHtml}
      ${notesHtml}
    `;

    container.appendChild(partCard);

    // Gắn sự kiện cho nháp
    if (part.allow_notes) {
      const ta = document.getElementById(`part-notes-${part.id}`);
      ta.addEventListener("input", () => {
        state.partNotes[part.id] = ta.value;
      });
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

    updateProgressHUD();
  }

  function buildQuestionCard(q) {
    const card = document.createElement("div");
    card.className = "question-card";
    card.id = `question-card-${q.id}`;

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
          <span class="muted" style="margin-left:8px;">Thời gian trả lời: <strong>${formatTime(q.answer_seconds)}</strong></span>
        </div>
        <span class="badge ${rec ? "badge-done" : "badge-pending"}" id="q-status-${q.id}">
          ${rec ? `✓ Đã ghi âm (${formatTime(rec.seconds)})` : "Chưa ghi âm"}
        </span>
      </div>

      <div class="prompt-zh-box zh">${escapeHtml(q.prompt_zh)}</div>

      ${imagesHtml}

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

    // Ghi âm
    card.querySelector(`#btn-rec-start-${q.id}`).addEventListener("click", () => startRecording(q));
    card.querySelector(`#btn-rec-stop-${q.id}`).addEventListener("click", () => stopRecording());

    return card;
  }

  async function startRecording(q) {
    if (state.activeRecorder && state.activeRecorder.state === "recording") {
      return false;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert("Trình duyệt không hỗ trợ ghi âm micro.");
      return false;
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

      const startedAtMs = Date.now();
      clearInterval(state.activeRecTimer);
      state.activeRecTimer = setInterval(() => {
        state.activeRecSeconds = Math.floor((Date.now() - startedAtMs) / 1000);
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
          seconds: Math.max(1, Math.ceil((Date.now() - startedAtMs) / 1000)),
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
        updateProgressHUD();
      };

      recorder.start(250);
      return true;
    } catch (err) {
      cleanupRecordingMedia();
      alert("Không thể ghi âm: " + err.message);
      return false;
    }
  }

  function stopRecording() {
    if (state.activeRecorder && state.activeRecorder.state === "recording") {
      const recorder = state.activeRecorder;
      return new Promise((resolve) => {
        recorder.addEventListener("stop", resolve, { once: true });
        recorder.stop();
      });
    }
    return Promise.resolve();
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

      $("#submit-modal").classList.remove("open");
      $("#screen-exam").classList.add("hidden");
      $("#screen-done").classList.remove("hidden");

      $("#done-code").textContent = result.code;
      $("#done-name").textContent = result.student_name;
      $("#done-class").textContent = result.student_class;
      $("#done-time").textContent = result.submitted_at;
      $("#done-duration").textContent = formatTime(state.totalSeconds);
      $("#done-results-link").href = `/results?code=${encodeURIComponent(result.code)}`;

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

(() => {
  const $ = (sel) => document.querySelector(sel);

  const state = {
    pin: sessionStorage.getItem("teacher_pin") || "",
    exam: null,
    submissions: [],
    selectedId: null,
    currentDetail: null,
  };

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  async function apiFetch(url, opts = {}) {
    const headers = { ...(opts.headers || {}), "X-Teacher-Pin": state.pin };
    const res = await fetch(url, { ...opts, headers });
    if (res.status === 401) {
      logoutTeacher();
      throw new Error("Phiên đăng nhập giáo viên hết hạn hoặc mã PIN không đúng.");
    }
    return res;
  }

  function logoutTeacher() {
    state.pin = "";
    sessionStorage.removeItem("teacher_pin");
    $("#teacher-dashboard").classList.add("hidden");
    $("#teacher-auth").classList.remove("hidden");
  }

  async function enterDashboard() {
    try {
      const exRes = await apiFetch("/api/teacher/exam");
      if (!exRes.ok) throw new Error("Không tải được cấu hình đề thi");
      state.exam = await exRes.json();
      $("#teacher-auth").classList.add("hidden");
      $("#teacher-dashboard").classList.remove("hidden");
      await loadSubmissions();
    } catch (err) {
      $("#teacher-auth-error").textContent = err.message;
      $("#teacher-auth-error").classList.remove("hidden");
    }
  }

  $("#teacher-login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pin = $("#teacher-pin").value.trim();
    const errEl = $("#teacher-auth-error");
    errEl.classList.add("hidden");
    try {
      const res = await fetch("/api/teacher/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Mã PIN không đúng");
      state.pin = pin;
      sessionStorage.setItem("teacher_pin", pin);
      await enterDashboard();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  });

  $("#btn-teacher-logout").addEventListener("click", logoutTeacher);

  async function loadSubmissions() {
    const params = new URLSearchParams();
    const q = $("#filter-q").value.trim();
    const sclass = $("#filter-class").value;
    const status = $("#filter-status").value;
    if (q) params.set("q", q);
    if (sclass) params.set("class", sclass);
    if (status) params.set("status", status);

    const res = await apiFetch("/api/teacher/submissions?" + params.toString());
    const data = await res.json();

    // Stats
    $("#stat-total").textContent = data.stats.total;
    $("#stat-pending").textContent = data.stats.pending;
    $("#stat-graded").textContent = data.stats.graded;
    $("#stat-avg").textContent = data.stats.avg_score !== null ? data.stats.avg_score : "-";

    // Populate class dropdown while keeping selected value
    const classSel = $("#filter-class");
    const prevClass = classSel.value;
    classSel.innerHTML = `<option value="">Tất cả các lớp</option>`;
    (data.classes || []).forEach((c) => {
      const opt = document.createElement("option");
      opt.value = c;
      opt.textContent = c;
      classSel.appendChild(opt);
    });
    classSel.value = prevClass;

    state.submissions = data.submissions || [];
    renderSubmissionsList();
  }

  function renderSubmissionsList() {
    const listEl = $("#submissions-list");
    listEl.innerHTML = "";
    if (state.submissions.length === 0) {
      listEl.innerHTML = `<p class="muted" style="margin:0;">Chưa có bài nộp nào phù hợp.</p>`;
      return;
    }

    state.submissions.forEach((s) => {
      const isGraded = s.status === "graded";
      const item = document.createElement("div");
      item.className = `sub-list-item ${s.id === state.selectedId ? "active" : ""}`;
      item.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <strong>${escapeHtml(s.student_name)}</strong>
          <span class="badge ${isGraded ? "badge-done" : "badge-pending"}">
            ${isGraded ? `✓ ${s.total_score ?? 0}/${s.max_score}` : "Chờ chấm"}
          </span>
        </div>
        <div class="muted" style="font-size:13px; margin-top:4px;">
          Lớp: <strong>${escapeHtml(s.student_class)}</strong> · Mã: <code>${escapeHtml(s.code)}</code>
        </div>
        <div class="muted" style="font-size:12px; margin-top:3px;">
          ${escapeHtml(s.submitted_at)} · Ghi âm ${s.recorded_count}/${state.exam.total_questions} câu
        </div>
      `;
      item.addEventListener("click", () => selectSubmission(s.id));
      listEl.appendChild(item);
    });
  }

  async function selectSubmission(subId) {
    state.selectedId = subId;
    renderSubmissionsList();
    const pane = $("#grading-pane");
    pane.innerHTML = `<div class="card"><p class="muted" style="margin:0;">Đang tải bài làm...</p></div>`;

    const res = await apiFetch(`/api/teacher/submissions/${encodeURIComponent(subId)}`);
    const detail = await res.json();
    state.currentDetail = detail;
    renderGradingPane(detail);
  }

  function renderGradingPane(detail) {
    const pane = $("#grading-pane");
    const ansMap = {};
    (detail.answers || []).forEach((a) => {
      ansMap[a.question_id] = a;
    });

    const isGraded = detail.status === "graded";
    let partsHtml = "";

    state.exam.parts.forEach((part) => {
      const partNote = detail.part_notes ? detail.part_notes[part.id] : "";
      let qHtml = "";

      part.questions.forEach((q) => {
        const ans = ansMap[q.id] || {
          question_id: q.id,
          has_audio: false,
          audio_url: null,
          recording_seconds: 0,
          play_count: 0,
          score: null,
          max_score: q.max_score,
          teacher_comment: "",
        };

        const imgsHtml =
          q.images && q.images.length > 0
            ? `<div class="pic-grid" style="grid-template-columns: repeat(3, 1fr);">
                ${q.images
                  .map(
                    (im) => `
                  <div class="pic-item" style="cursor:default;">
                    <img src="${im.url}" alt="${escapeHtml(im.label)}" style="height:110px;" />
                    <div class="pic-caption" style="font-size:12px;">${escapeHtml(im.label)}</div>
                  </div>
                `
                  )
                  .join("")}
               </div>`
            : "";

        qHtml += `
          <div class="question-card" style="margin-top:14px;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
              <div>
                <span class="q-badge">${escapeHtml(q.title)}</span>
                <span class="zh" style="margin-left:8px; font-weight:700;">${escapeHtml(q.prompt_zh)}</span>
              </div>
              <span class="muted" style="font-size:12.5px;">
                Số lần nghe đề: ${ans.play_count} · Thời lượng nói: ${formatTime(ans.recording_seconds)}
              </span>
            </div>

            ${imgsHtml}

            <div class="alert alert-info" style="margin:10px 0; font-size:13.5px;">
              <div><strong>Đáp án / Nội dung chuẩn để đối chiếu:</strong></div>
              <div class="zh" style="margin-top:4px; white-space:pre-line;">${escapeHtml(q.teacher_script || "")}</div>
              ${q.teacher_rubric ? `<div class="muted" style="margin-top:4px; color:#1e3a8a;"><em>Tiêu chí: ${escapeHtml(q.teacher_rubric)}</em></div>` : ""}
            </div>

            ${
              ans.has_audio && ans.audio_url
                ? `<div class="audio-panel" style="margin:10px 0;">
                    <div class="audio-panel-head">
                      <strong>🎧 Bài ghi âm của học viên</strong>
                      <div style="display:flex; gap:6px; align-items:center;">
                        <span class="muted" style="font-size:12px;">Tốc độ:</span>
                        <button type="button" class="btn btn-sm speed-btn" data-qid="${q.id}" data-rate="0.75">0.75x</button>
                        <button type="button" class="btn btn-sm speed-btn" data-qid="${q.id}" data-rate="1">1x</button>
                        <button type="button" class="btn btn-sm speed-btn" data-qid="${q.id}" data-rate="1.25">1.25x</button>
                      </div>
                    </div>
                    <audio id="teacher-aud-${q.id}" controls preload="metadata" src="${ans.audio_url}"></audio>
                   </div>`
                : `<div class="alert alert-warn" style="margin:10px 0;">⚠️ Học viên chưa ghi âm câu này.</div>`
            }

            <div class="form-grid" style="margin-top:10px; grid-template-columns: 180px 1fr;">
              <div class="field">
                <label for="score-${q.id}">Điểm (tối đa ${ans.max_score})</label>
                <input
                  id="score-${q.id}"
                  data-score-qid="${q.id}"
                  class="input q-score-input"
                  type="number"
                  step="0.5"
                  min="0"
                  max="${ans.max_score}"
                  value="${ans.score !== null && ans.score !== undefined ? ans.score : ""}"
                  placeholder="0 - ${ans.max_score}"
                />
              </div>
              <div class="field">
                <label for="comment-${q.id}">Nhận xét cho Câu ${q.number}</label>
                <input
                  id="comment-${q.id}"
                  data-comment-qid="${q.id}"
                  class="input"
                  type="text"
                  value="${escapeHtml(ans.teacher_comment || "")}"
                  placeholder="Ví dụ: Phát âm rõ, cần bổ sung vế cuối..."
                />
              </div>
            </div>
          </div>
        `;
      });

      partsHtml += `
        <div style="margin-top:20px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="badge badge-red">${escapeHtml(part.title)}</span>
            <strong class="zh">${escapeHtml(part.subtitle)}</strong>
          </div>
          ${
            partNote
              ? `<div class="alert alert-warn" style="margin-top:8px;"><strong>📝 Giấy nháp dàn ý của học viên:</strong><div style="white-space:pre-line; margin-top:4px;">${escapeHtml(partNote)}</div></div>`
              : ""
          }
          ${qHtml}
        </div>
      `;
    });

    pane.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
              <span class="badge badge-red">${escapeHtml(detail.code)}</span>
              <h2 class="h1" style="margin:0;">${escapeHtml(detail.student_name)} · Lớp ${escapeHtml(detail.student_class)}</h2>
            </div>
            <div class="muted" style="margin-top:4px;">
              Nộp lúc: ${escapeHtml(detail.submitted_at)} · Tổng thời gian làm: ${formatTime(detail.duration_seconds)}
              ${detail.student_note ? ` · Ghi chú HV: ${escapeHtml(detail.student_note)}` : ""}
            </div>
          </div>
          <div style="text-align:right;">
            <span class="badge ${isGraded ? "badge-done" : "badge-pending"}" style="font-size:13.5px; padding:6px 12px;">
              ${isGraded ? `✓ Đã trả kết quả (${detail.graded_at || ""})` : "⏳ Chờ chấm"}
            </span>
            <div style="font-size:20px; font-weight:800; margin-top:6px; color:var(--primary);">
              Tổng: <span id="live-total-score">${detail.total_score ?? 0}</span> / ${detail.max_score}
            </div>
          </div>
        </div>

        ${partsHtml}

        <div class="card" style="background:var(--surface-alt); margin-top:20px; margin-bottom:0;">
          <h3 class="h3">Tổng kết & Trả kết quả cho học viên</h3>
          <div class="form-grid" style="margin-top:10px;">
            <div class="field">
              <label for="graded-by">Giáo viên chấm</label>
              <input id="graded-by" class="input" type="text" value="${escapeHtml(detail.graded_by || "Giáo viên")}" />
            </div>
          </div>
          <div class="field" style="margin-top:10px;">
            <label for="overall-feedback">Nhận xét chung toàn bài</label>
            <textarea id="overall-feedback" placeholder="Nhận xét tổng quan về phát âm, từ vựng, ngữ pháp, độ trôi chảy...">${escapeHtml(detail.overall_feedback || "")}</textarea>
          </div>

          <div id="grade-msg" class="hidden"></div>

          <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-top:16px; flex-wrap:wrap;">
            <button type="button" id="btn-delete-sub" class="btn btn-sm" style="color:var(--danger); border-color:#fecaca;">🗑 Xóa bài nộp này</button>
            <div style="display:flex; gap:10px; flex-wrap:wrap;">
              <button type="button" id="btn-save-draft" class="btn">Lưu nháp điểm</button>
              <button type="button" id="btn-publish-grade" class="btn btn-jade">✓ Chấm xong & Trả kết quả</button>
            </div>
          </div>
        </div>
      </div>
    `;

    // Ngăn phát chồng nhiều file ghi âm
    pane.querySelectorAll("audio").forEach((aud) => {
      aud.addEventListener("play", () => {
        pane.querySelectorAll("audio").forEach((other) => {
          if (other !== aud && !other.paused) other.pause();
        });
      });
    });

    // Tốc độ phát
    pane.querySelectorAll(".speed-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const aud = document.getElementById(`teacher-aud-${btn.dataset.qid}`);
        if (aud) aud.playbackRate = parseFloat(btn.dataset.rate);
      });
    });

    // Tự động tính tổng điểm khi nhập
    const recalcTotal = () => {
      let sum = 0;
      pane.querySelectorAll(".q-score-input").forEach((inp) => {
        const v = parseFloat(inp.value);
        if (!Number.isNaN(v)) sum += v;
      });
      $("#live-total-score").textContent = Math.round(sum * 100) / 100;
    };
    pane.querySelectorAll(".q-score-input").forEach((inp) => {
      inp.addEventListener("input", recalcTotal);
    });

    $("#btn-save-draft").addEventListener("click", () => saveGrade(false));
    $("#btn-publish-grade").addEventListener("click", () => saveGrade(true));
    $("#btn-delete-sub").addEventListener("click", () => deleteSubmission(detail.id));
  }

  async function saveGrade(publish) {
    if (!state.currentDetail) return;
    const msgEl = $("#grade-msg");
    msgEl.className = "hidden";

    const answers = [];
    document.querySelectorAll(".q-score-input").forEach((inp) => {
      const qid = inp.dataset.scoreQid;
      const commentInp = document.querySelector(`[data-comment-qid="${qid}"]`);
      answers.push({
        question_id: qid,
        score: inp.value === "" ? null : parseFloat(inp.value),
        teacher_comment: commentInp ? commentInp.value.trim() : "",
      });
    });

    const payload = {
      publish,
      graded_by: $("#graded-by").value.trim() || "Giáo viên",
      overall_feedback: $("#overall-feedback").value.trim(),
      answers,
    };

    try {
      const res = await apiFetch(`/api/teacher/submissions/${encodeURIComponent(state.currentDetail.id)}/grade`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lưu điểm thất bại");

      await loadSubmissions();
      await selectSubmission(state.currentDetail.id);

      const newMsg = $("#grade-msg");
      newMsg.className = "alert alert-success";
      newMsg.textContent = publish
        ? "✓ Đã chấm điểm và trả kết quả cho học viên thành công!"
        : "✓ Đã lưu nháp điểm.";
    } catch (err) {
      msgEl.className = "alert alert-error";
      msgEl.textContent = err.message;
    }
  }

  async function deleteSubmission(subId) {
    if (!confirm("Bạn có chắc muốn xóa vĩnh viễn bài nộp này và các file ghi âm kèm theo?")) return;
    const res = await apiFetch(`/api/teacher/submissions/${encodeURIComponent(subId)}`, {
      method: "DELETE",
    });
    if (res.ok) {
      state.selectedId = null;
      state.currentDetail = null;
      $("#grading-pane").innerHTML = `<div class="card"><p class="muted" style="margin:0;">Đã xóa bài nộp. Chọn một bài khác ở danh sách bên trái.</p></div>`;
      await loadSubmissions();
    }
  }

  $("#btn-refresh").addEventListener("click", loadSubmissions);
  $("#filter-class").addEventListener("change", loadSubmissions);
  $("#filter-status").addEventListener("change", loadSubmissions);
  $("#filter-q").addEventListener("input", () => {
    clearTimeout(window._filterTimer);
    window._filterTimer = setTimeout(loadSubmissions, 250);
  });

  $("#btn-export-csv").addEventListener("click", () => {
    window.location.href = `/api/teacher/export.csv?pin=${encodeURIComponent(state.pin)}`;
  });

  if (state.pin) {
    enterDashboard();
  }
})();

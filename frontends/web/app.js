/* GenericAgent Web UI — Frontend Logic */

// ═══════════════════════════════════════════════════════════════
// State
// ═══════════════════════════════════════════════════════════════
const state = {
  sessions: [],
  activeId: null,
  streaming: false,
  _streamEl: null,
  _streamingSid: null,
  _streamContent: "",
  _bgStreams: {},
};

// Load saved settings from localStorage
(function loadSettings() {
  try {
    // Migrate old key
    const oldUI = localStorage.getItem('ga-ui-font-size');
    if (oldUI) { localStorage.removeItem('ga-ui-font-size'); }

    const msgSize = localStorage.getItem('ga-font-size');
    if (msgSize) {
      document.documentElement.style.setProperty('--msg-font-size', msgSize + 'px');
    }
    const uiZoom = localStorage.getItem('ga-ui-zoom');
    if (uiZoom) {
      document.documentElement.style.setProperty('--ui-zoom', uiZoom);
    }
  } catch(e) { console.warn('[Settings] localStorage unavailable:', e); }
})();

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

// ═══════════════════════════════════════════════════════════════
// API
// ═══════════════════════════════════════════════════════════════
const api = {
  async get(url) { const r = await fetch(url); return r.json(); },
  async post(url, data) {
    const r = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: data ? JSON.stringify(data) : undefined,
    });
    return r.json();
  },
  async del(url) { const r = await fetch(url, { method: "DELETE" }); return r.json(); },
};

// ═══════════════════════════════════════════════════════════════
// Sessions
// ═══════════════════════════════════════════════════════════════
async function loadSessions() {
  state.sessions = await api.get("/api/sessions");
  renderSessionList();
}

async function createSession() {
  const sess = await api.post("/api/sessions");
  state.sessions.unshift(sess);
  switchSession(sess.id);
  renderSessionList();
  closeSidebarMobile();
}

async function deleteSession(sid, e) {
  e && e.stopPropagation();
  await api.del(`/api/sessions/${sid}`);
  state.sessions = state.sessions.filter((s) => s.id !== sid);
  if (state.activeId === sid) {
    state.activeId = null;
    showWelcome();
  }
  renderSessionList();
}

async function switchSession(sid) {
  // Don't abort the old session — let it continue running in background
  // Just detach frontend streaming UI from old session
  if (state.streaming && state._streamingSid !== sid) {
    if (state._streamingSid) {
      if (!state._bgStreams[state._streamingSid]) state._bgStreams[state._streamingSid] = {};
      state._bgStreams[state._streamingSid].content = state._streamContent || "";
      setSessionStatus(state._streamingSid, "running");
    }
    if (state._streamEl) state._streamEl.classList.remove("streaming-cursor");
    state.streaming = false;
    state._streamEl = null;
    state._streamingSid = null;
    state._streamContent = "";
    setInputMode("send");
  }
  state.activeId = sid;
  renderSessionList();

  const data = await api.get(`/api/sessions/${sid}`);
  const sess = state.sessions.find((s) => s.id === sid);
  if (sess) Object.assign(sess, data);

  // Check if this session is still streaming in the background
  if (data.status === "running") {
    // Reconnect to the background stream
    state.streaming = true;
    state._streamingSid = sid;
    state._streamContent = (state._bgStreams[sid] && state._bgStreams[sid].content) || "";
    renderMessages(data.messages || []);
    const assistantEl = appendMessage("assistant", "");
    const contentEl = assistantEl.querySelector(".msg-content");
    contentEl.classList.add("streaming-cursor");
    contentEl.innerHTML = renderMarkdown(state._streamContent || "后台任务仍在运行，等待新的输出...");
    state._streamEl = contentEl;
    setInputMode("stop");
    updateUI();
  } else {
    renderMessages(data.messages || []);
  }
  updateTopBar(data);
  hideWelcome();
  closeSidebarMobile();
  scrollBottom();
}

// ═══════════════════════════════════════════════════════════════
// WebSocket
// ═══════════════════════════════════════════════════════════════
const socket = io();

// ═══════════════════════════════════════════════════════════════
// Chat
// ═══════════════════════════════════════════════════════════════
async function sendMessage() {
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text || state.streaming) return;

  // Auto-create session if none active
  if (!state.activeId) {
    const sess = await api.post("/api/sessions");
    state.sessions.unshift(sess);
    state.activeId = sess.id;
    renderSessionList();
    updateTopBar(sess);
  }

  input.value = "";
  autoResize(input);
  updateSendBtn();

  // Add user message
  appendMessage("user", text);
  hideWelcome();
  scrollBottom();

  // Start streaming
  state.streaming = true;
  state._streamingSid = state.activeId;  // Track which session is streaming
  state._streamContent = "";
  state._lastSendText = text;
  setSessionStatus(state.activeId, "running");
  updateUI();

  const assistantEl = appendMessage("assistant", "");
  const contentEl = assistantEl.querySelector(".msg-content");
  contentEl.classList.add("streaming-cursor");
  state._streamEl = contentEl;

  // Send via WebSocket
  socket.emit("chat", { session_id: state.activeId, message: text });
}

// ── Socket event handlers ──
socket.on("update", (data) => {
  const eventSid = data.session_id;
  if (eventSid && eventSid !== state.activeId) {
    // Background session — store content silently
    if (!state._bgStreams[eventSid]) state._bgStreams[eventSid] = {};
    state._bgStreams[eventSid].content = data.content;
    setSessionStatus(eventSid, "running");
    // Update sidebar indicator
    renderSessionList();
    return;
  }
  if (eventSid) setSessionStatus(eventSid, "running");
  state._streamContent = data.content || "";
  const el = state._streamEl;
  if (!el) return;
  el.innerHTML = renderMarkdown(data.content);
  scrollBottom();
});

socket.on("done", (data) => {
  const eventSid = data.session_id;
  if (eventSid && eventSid !== state.activeId) {
    // Background session completed — store final content and clean up
    delete state._bgStreams[eventSid];
    setSessionStatus(eventSid, "idle");
    updateSessionFromDone(eventSid, data);
    renderSessionList();
    return;
  }
  const el = state._streamEl;
  if (!el) return;
  el.classList.remove("streaming-cursor");
  el.innerHTML = renderMarkdown(data.content);
  highlightCodeBlocks(el);

  if (data.files && data.files.length) {
    const filesEl = document.createElement("div");
    filesEl.className = "msg-files";
    data.files.forEach((f) => {
      filesEl.innerHTML += `<span class="msg-file">📄 ${escapeHtml(f.split(/[\\/]/).pop())}</span>`;
    });
    el.parentElement.appendChild(filesEl);
  }

  // Update session title from server
  updateSessionFromDone(eventSid || state.activeId, data);

  state.streaming = false;
  state._streamEl = null;
  state._streamingSid = null;
  state._streamContent = "";
  if (eventSid || state.activeId) setSessionStatus(eventSid || state.activeId, "idle");
  updateUI();
  scrollBottom();

  // Update hidden timestamp for launch.pyw idle_monitor
  const lrt = document.getElementById("last-reply-time");
  if (lrt) lrt.textContent = Math.floor(Date.now() / 1000);
});

socket.on("error", (data) => {
  const eventSid = data.session_id;
  if (eventSid && eventSid !== state.activeId) {
    delete state._bgStreams[eventSid];
    setSessionStatus(eventSid, "idle");
    renderSessionList();
    return;
  }
  const el = state._streamEl;
  if (el) {
    el.classList.remove("streaming-cursor");
    el.textContent = "❌ " + (data.message || "未知错误");
  }
  state.streaming = false;
  state._streamEl = null;
  state._streamingSid = null;
  state._streamContent = "";
  if (eventSid || state.activeId) setSessionStatus(eventSid || state.activeId, "idle");
  updateUI();
});

function quickSend(text) {
  if (!state.activeId) {
    api.post("/api/sessions").then((sess) => {
      state.sessions.unshift(sess);
      state.activeId = sess.id;
      renderSessionList();
      hideWelcome();
      updateTopBar(sess);
      $("#chat-input").value = text;
      sendMessage();
    });
  } else {
    $("#chat-input").value = text;
    sendMessage();
  }
}

function abortTask() {
  if (!state.activeId) return;
  socket.emit("abort", { session_id: state.activeId });
  // Immediately reset frontend state — don't wait for backend 'done' which
  // may never come if the agent is stuck in an LLM API call
  if (state._streamEl) {
    state._streamEl.classList.remove("streaming-cursor");
  }
  state.streaming = false;
  state._streamEl = null;
  state._streamingSid = null;
  state._streamContent = "";
  delete state._bgStreams[state.activeId];
  setSessionStatus(state.activeId, "idle");
  setInputMode("send");
  updateUI();
}

// ═══════════════════════════════════════════════════════════════
// Rendering
// ═══════════════════════════════════════════════════════════════
function renderSessionList() {
  const el = $("#session-list");
  el.innerHTML = state.sessions
    .map((s) => {
      const isActive = s.id === state.activeId;
      const isBgRunning = state._bgStreams && state._bgStreams[s.id];
      const isRunning = s.status === "running" || isBgRunning;
      const statusLabel = isRunning ? (isActive ? "运行中" : "后台") : "";
      const titleText = isRunning ? `${s.title} · ${statusLabel}` : s.title;
      return `
      <div class="session-item ${isActive ? "active" : ""} ${isRunning ? "running" : ""}"
        onclick="switchSession('${s.id}')" title="${escapeAttr(titleText)}">
        <div class="dot"></div>
        <span class="label">${escapeHtml(s.title)}</span>
        ${isRunning ? `<span class="run-badge">${statusLabel}</span>` : ""}
        <span class="del-btn" onclick="deleteSession('${s.id}', event)" title="删除">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </span>
      </div>
    `;
    }).join("");
}

function setSessionStatus(sid, status) {
  const sess = state.sessions.find((s) => s.id === sid);
  if (sess) sess.status = status;
}

function updateSessionFromDone(sid, data) {
  const sess = state.sessions.find((s) => s.id === sid);
  if (!sess) return;
  sess.status = "idle";
  if (data.title) sess.title = data.title;
  if (typeof sess.message_count === "number") sess.message_count += 1;
}

function renderMessages(messages) {
  const el = $("#messages");
  el.innerHTML = "";
  messages.forEach((m) => appendMessage(m.role, m.content, m.files));
}

function appendMessage(role, content, files) {
  const el = $("#messages");
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  const avatar = role === "user" ? "U" : "GA";
  const label = role === "user" ? "You" : "Agent";
  div.innerHTML = `
    <div class="msg-avatar">${avatar}</div>
    <div class="msg-body">
      <div class="msg-role">${label}</div>
      <div class="msg-content">${content ? renderMarkdown(content) : ""}</div>
      ${files && files.length ? `<div class="msg-files">${files.map((f) => `<span class="msg-file">📄 ${escapeHtml(f.split(/[\\/]/).pop())}</span>`).join("")}</div>` : ""}
    </div>
  `;
  el.appendChild(div);
  highlightCodeBlocks(div);
  return div;
}

function updateTopBar(data) {
  if (!data) return;
  $("#session-title-display").textContent = data.title || "";
  $("#mobile-title").textContent = data.title || "GenericAgent";
  $("#llm-name").textContent = data.llm || "--";
}

function updateUI() {
  const runInd = $("#running-indicator");
  const stopBtn = $("#stop-btn");
  const sendBtn = $("#send-btn");
  if (state.streaming) {
    if (runInd) runInd.style.display = "inline-flex";
    if (stopBtn) stopBtn.style.display = "inline-block";
    sendBtn.classList.remove("active");
  } else {
    if (runInd) runInd.style.display = "none";
    if (stopBtn) stopBtn.style.display = "none";
    updateSendBtn();
  }
  // Update session status dots
  renderSessionList();
}

function updateSendBtn() {
  const btn = $("#send-btn");
  const hasText = $("#chat-input").value.trim().length > 0;
  btn.classList.toggle("active", hasText && !state.streaming);
}

function setInputMode(mode) {
  const stopBtn = $("#stop-btn");
  if (stopBtn) stopBtn.style.display = mode === "stop" ? "inline-block" : "none";
  updateSendBtn();
}

// ── Toolbar Menu ──
function toggleToolbarMenu() {
  const dd = $("#toolbar-dropdown");
  dd.classList.toggle("show");
}
function closeToolbarMenu() {
  const dd = $("#toolbar-dropdown");
  dd.classList.remove("show");
}
// Close menu on outside click
document.addEventListener("click", (e) => {
  const wrap = e.target.closest(".toolbar-menu-wrap");
  if (!wrap) closeToolbarMenu();
});

// ── Reinject Tools ──
async function reinjectTools() {
  if (!state.activeId) return alert("请先创建或选择一个会话");
  try {
    const result = await api.post(`/api/sessions/${state.activeId}/reinject_tools`);
    alert(result.message || "已重新注入工具");
  } catch (e) {
    alert("注入失败: " + e.message);
  }
}

function showWelcome() {
  $("#welcome").style.display = "flex";
  $("#messages").innerHTML = "";
  $("#session-title-display").textContent = "";
  $("#mobile-title").textContent = "GenericAgent";
  $("#llm-name").textContent = "--";
}

function hideWelcome() {
  $("#welcome").style.display = "none";
}

function scrollBottom() {
  const area = $("#chat-area");
  requestAnimationFrame(() => { area.scrollTop = area.scrollHeight; });
}

// ═══════════════════════════════════════════════════════════════
// Markdown (lightweight)
// ═══════════════════════════════════════════════════════════════

// Strip internal agent tags (matches Python clean_reply behavior)
function cleanTags(text) {
  if (!text) return "";
  // Remove <thinking>...</thinking>, <summary>...</summary>, <tool_use>...</tool_use>, <file_content>...</file_content>
  text = text.replace(/<(thinking|summary|tool_use|file_content)>[\s\S]*?<\/\1>/g, "");
  // Remove [FILE:...] markers (already extracted separately)
  text = text.replace(/\[FILE:[^\]]+\]/g, "");
  // Remove [Info] blocks wrapped in any number of backticks (agent uses 5: `````\n[Info]...\n`````)
  text = text.replace(/`{3,}\n\[Info\][^\n]*\n`{3,}/g, "");
  // Remove any remaining standalone [Info] lines
  text = text.replace(/^\[Info\].*$/gm, "");
  // Collapse excessive newlines
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

function renderMarkdown(text) {
  if (!text) return "";
  // ── Fold turns (match original project's fold_turns logic) ──
  // Protect 4+ backtick blocks from being split (sub-agent nested "LLM Running" markers)
  const placeholders = [];
  const safeText = text.replace(/`{4,}[\s\S]*?`{4,}/g, (m) => {
    placeholders.push(m);
    return `\x00PH${placeholders.length - 1}\x00`;
  });
  const turnRe = /(\**LLM Running \(Turn \d+\) \.\.\.\**)/;
  let parts = safeText.split(turnRe);
  // Restore placeholders in all parts
  parts = parts.map(p => p.replace(/\x00PH(\d+)\x00/g, (_, i) => placeholders[parseInt(i)]));
  if (parts.length >= 4) {
    // Has multiple turns — fold all except the last
    let result = "";
    // Pre-turn text
    if (parts[0].trim()) result += markdownToHtml(cleanTags(parts[0]));
    // Pair up: [marker, content, marker, content, ...]
    const turns = [];
    for (let i = 1; i < parts.length; i += 2) {
      turns.push({ marker: parts[i], content: parts[i + 1] || "" });
    }
    for (let idx = 0; idx < turns.length; idx++) {
      const { marker, content } = turns[idx];
      if (idx < turns.length - 1) {
        // Fold this turn — extract summary title if available (before cleaning)
        let title = marker.replace(/\*/g, "");
        // Strip 3+ backtick blocks and thinking tags before searching for summary
        const _c = content.replace(/`{3,}[\s\S]*?`{3,}|<thinking>[\s\S]*?<\/thinking>/g, '');
        const sumMatch = _c.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/);
        if (sumMatch) {
          title = sumMatch[1].split("\n")[0].trim();
          if (title.length > 50) title = title.slice(0, 50) + "...";
        }
        // Extract tool calls for a compact preview
        const toolCalls = [];
        const toolRe = /[🔧🛠]\s*(\w+)\(/g;
        let m;
        while ((m = toolRe.exec(content)) !== null) toolCalls.push(m[1]);
        if (toolCalls.length && !sumMatch) {
          title += " · " + toolCalls.join(", ");
        }
        result += `<details class="turn-fold"><summary class="turn-summary">${escapeHtml(title)}</summary><div class="turn-content">${markdownToHtml(cleanTags(content))}</div></details>`;
      } else {
        // Last turn — show expanded (clean tags from final content)
        result += markdownToHtml(cleanTags(marker + content));
      }
    }
    return result;
  }
  // No turn markers — single response, clean and render
  return markdownToHtml(cleanTags(text));
}

const COPY_SVG = '<svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>';
const CHECK_SVG = '<svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>';

// ── Configure marked.js ──
(function initMarked() {
  if (typeof marked === 'undefined') return;

  const renderer = new marked.Renderer();

  // Custom code block renderer — OneDark + copy button + Mermaid/LaTeX support
  renderer.code = function(obj) {
    // marked v12 passes an object { text, lang, escaped }
    const code = typeof obj === 'object' ? (obj.text || '') : obj;
    const lang = typeof obj === 'object' ? (obj.lang || '') : arguments[1] || '';

    // LaTeX / math code blocks — render with KaTeX
    if (lang === 'latex' || lang === 'math' || lang === 'tex') {
      let latex = code.trim();
      // Strip \[...\] or $$...$$ wrappers if present
      latex = latex.replace(/^\\\[/, '').replace(/\\\]$/, '').trim();
      latex = latex.replace(/^\$\$/, '').replace(/\$\$$/, '').trim();
      // Also handle any remaining %%LATEX_BLOCK_N%% placeholders
      latex = latex.replace(/%%LATEX_(?:BLOCK|INLINE)_\d+%%/g, '').trim();
      if (typeof katex !== 'undefined' && latex) {
        try {
          return katex.renderToString(latex, { displayMode: true, throwOnError: false, trust: true });
        } catch(e) { /* fall through to code block */ }
      }
    }

    // Mermaid diagram
    if (lang === 'mermaid') {
      return `<div class="mermaid">${code}</div>`;
    }

    // Regular code block with highlight.js
    let highlighted = code;
    if (typeof hljs !== 'undefined' && lang && hljs.getLanguage(lang)) {
      try { highlighted = hljs.highlight(code, { language: lang }).value; }
      catch(e) { highlighted = escapeHtml(code); }
    } else if (typeof hljs !== 'undefined') {
      try { highlighted = hljs.highlightAuto(code).value; }
      catch(e) { highlighted = escapeHtml(code); }
    } else {
      highlighted = escapeHtml(code);
    }

    return `<div class="code-block-wrapper"><button class="code-copy-btn" onclick="copyCode(this)" title="复制">${COPY_SVG}</button><pre><code class="hljs${lang ? ' language-' + lang : ''}">${highlighted}</code></pre></div>`;
  };

  // Inline code
  renderer.codespan = function(obj) {
    const code = typeof obj === 'object' ? (obj.text || '') : obj;
    return `<code>${code}</code>`;
  };

  // Links open in new tab
  renderer.link = function(href, title, text) {
    // marked.js passes (href, title, text) as separate args
    // or as a single object {href, title, tokens/text} depending on version
    if (typeof href === 'object') {
      text = href.text || href.title || '';
      title = href.title || null;
      href = href.href || '';
    }
    if (!text) text = href;  // fallback: show URL as link text
    return `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
  };

  // Use marked.use() — the correct v12 API
  marked.use({
    renderer: renderer,
    breaks: true,
    gfm: true,
  });
})();

// Initialize Mermaid
(function initMermaid() {
  if (typeof mermaid !== 'undefined') {
    mermaid.initialize({
      startOnLoad: false,
      theme: 'neutral',
      fontFamily: 'Noto Sans SC, sans-serif',
      securityLevel: 'loose',
    });
  }
})();

/**
 * Convert markdown text to HTML using marked.js.
 * Handles 3/4/5-backtick fences by normalizing to 3 before passing to marked.
 */
function markdownToHtml(text) {
  if (!text) return "";

  // Normalize multi-backtick fences (4+) to triple backticks for marked.js
  text = text.replace(/`{4,}(\w*)\n([\s\S]*?)`{4,}/g, '```$1\n$2```');

  // ── Protect special blocks from marked processing ──

  // Mermaid diagrams — extract before marked to prevent HTML escaping of arrows etc.
  const mermaidBlocks = [];
  text = text.replace(/```mermaid\n([\s\S]*?)```/g, (_, code) => {
    const idx = mermaidBlocks.length;
    mermaidBlocks.push(code.trim());
    return `%%MERMAID_BLOCK_${idx}%%`;
  });

  // LaTeX code blocks (```latex, ```math, ```tex) — extract before \[...\] to prevent conflicts
  const latexBlocks = [];
  text = text.replace(/```(?:latex|math|tex)\n([\s\S]*?)```/g, (_, code) => {
    let latex = code.trim();
    // Strip \[...\] or $$...$$ wrappers if present inside
    latex = latex.replace(/^\\\[/, '').replace(/\\\]$/, '').trim();
    latex = latex.replace(/^\$\$/, '').replace(/\$\$$/, '').trim();
    const idx = latexBlocks.length;
    latexBlocks.push({ display: true, latex });
    return `%%LATEX_BLOCK_${idx}%%`;
  });

  // Block LaTeX: $$ ... $$
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, (_, latex) => {
    const idx = latexBlocks.length;
    latexBlocks.push({ display: true, latex: latex.trim() });
    return `%%LATEX_BLOCK_${idx}%%`;
  });
  // Block LaTeX: \[ ... \]
  text = text.replace(/\\\[([\s\S]*?)\\\]/g, (_, latex) => {
    const idx = latexBlocks.length;
    latexBlocks.push({ display: true, latex: latex.trim() });
    return `%%LATEX_BLOCK_${idx}%%`;
  });
  // Inline LaTeX: \( ... \)
  text = text.replace(/\\\(([\s\S]*?)\\\)/g, (_, latex) => {
    const idx = latexBlocks.length;
    latexBlocks.push({ display: false, latex: latex.trim() });
    return `%%LATEX_INLINE_${idx}%%`;
  });
  // Inline LaTeX: $ ... $ (but not $$ or currency like $10)
  text = text.replace(/(?<!\$)\$(?!\$)([^\n$]+?)\$(?!\$)/g, (_, latex) => {
    const idx = latexBlocks.length;
    latexBlocks.push({ display: false, latex: latex.trim() });
    return `%%LATEX_INLINE_${idx}%%`;
  });

  // ── Parse markdown ──
  let html;
  if (typeof marked !== 'undefined') {
    html = marked.parse(text);
  } else {
    html = escapeHtml(text).replace(/\n/g, '<br>');
  }

  // ── Restore Mermaid blocks ──
  mermaidBlocks.forEach((code, idx) => {
    const placeholder = `%%MERMAID_BLOCK_${idx}%%`;
    // HTML-escape so <br/> and special chars survive innerHTML insertion
    const escaped = escapeHtml(code);
    html = html.replace(placeholder, `<div class="mermaid">${escaped}</div>`);
  });

  // ── Restore LaTeX blocks ──
  latexBlocks.forEach((item, idx) => {
    let rendered;
    if (typeof katex !== 'undefined') {
      try {
        rendered = katex.renderToString(item.latex, {
          displayMode: item.display,
          throwOnError: false,
          trust: true,
        });
      } catch(e) {
        rendered = `<code>${escapeHtml(item.latex)}</code>`;
      }
    } else {
      rendered = item.display
        ? `<pre class="math-block">${escapeHtml(item.latex)}</pre>`
        : `<code class="math-inline">${escapeHtml(item.latex)}</code>`;
    }
    html = html.replace(`%%LATEX_BLOCK_${idx}%%`, rendered);
    html = html.replace(`%%LATEX_INLINE_${idx}%%`, rendered);
  });

  return html;
}

/**
 * Post-process rendered HTML: trigger highlight.js on remaining blocks + Mermaid diagrams
 */
function highlightCodeBlocks(container) {
  // Highlight any un-highlighted code blocks
  if (typeof hljs !== 'undefined') {
    container.querySelectorAll('pre code:not([data-highlighted])').forEach(block => {
      hljs.highlightElement(block);
    });
  }
  // Render Mermaid diagrams
  if (typeof mermaid !== 'undefined') {
    const mermaidEls = container.querySelectorAll('.mermaid:not([data-processed])');
    if (mermaidEls.length) {
      mermaidEls.forEach(async (el, i) => {
        el.setAttribute('data-processed', 'true');
        const id = 'mermaid-' + Date.now() + '-' + i;
        const code = el.textContent.trim();
        try {
          const { svg } = await mermaid.render(id, code);
          el.innerHTML = svg;
          // Add click-to-expand
          el.style.cursor = 'pointer';
          el.title = '点击放大查看';
          // Add expand hint icon
          const hint = document.createElement('div');
          hint.className = 'mermaid-expand-hint';
          hint.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg> 点击放大';
          el.appendChild(hint);
          el.addEventListener('click', () => openMermaidLightbox(svg));
        } catch(e) {
          console.warn('Mermaid render error:', e);
          el.innerHTML = `<pre style="text-align:left"><code>${escapeHtml(code)}</code></pre>`;
        }
      });
    }
  }
}

/** Mermaid Lightbox — Pan/Zoom Viewer */
const mermaidViewer = {
  overlay: null, canvas: null, wrapper: null, zoomLabel: null,
  scale: 1, panX: 0, panY: 0,
  dragging: false, startX: 0, startY: 0, startPanX: 0, startPanY: 0,
  spaceDown: false, svgW: 800, svgH: 600,

  init() {
    if (this.overlay) return;
    const el = document.createElement('div');
    el.id = 'mermaid-lightbox';
    el.className = 'mlb-overlay';
    el.innerHTML = `
      <div class="mlb-toolbar">
        <button class="mlb-btn" data-action="zoomIn" title="放大">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
        </button>
        <span class="mlb-zoom-label">100%</span>
        <button class="mlb-btn" data-action="zoomOut" title="缩小">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
        </button>
        <div class="mlb-sep"></div>
        <button class="mlb-btn" data-action="fitView" title="适应窗口">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 00-2 2v3m18 0V5a2 2 0 00-2-2h-3m0 18h3a2 2 0 002-2v-3M3 16v3a2 2 0 002 2h3"/></svg>
        </button>
        <button class="mlb-btn" data-action="resetZoom" title="实际大小">1:1</button>
        <div class="mlb-sep"></div>
        <button class="mlb-btn mlb-close-btn" data-action="close" title="关闭 (ESC)">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="mlb-hint">滚轮缩放 · 拖拽移动 · 空格+拖拽移动</div>
      <div class="mlb-canvas"><div class="mlb-wrapper"></div></div>
    `;
    document.body.appendChild(el);
    this.overlay = el;
    this.canvas = el.querySelector('.mlb-canvas');
    this.wrapper = el.querySelector('.mlb-wrapper');
    this.zoomLabel = el.querySelector('.mlb-zoom-label');

    // Toolbar buttons
    el.querySelectorAll('.mlb-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const action = btn.dataset.action;
        if (action === 'zoomIn') this.zoom(1.3);
        else if (action === 'zoomOut') this.zoom(1 / 1.3);
        else if (action === 'fitView') this.fitToView();
        else if (action === 'resetZoom') this.resetZoom();
        else if (action === 'close') this.close();
      });
    });

    // Mouse wheel zoom
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const rect = this.canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      this.zoomAt(factor, mx, my);
    }, { passive: false });

    // Pan — drag
    this.canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.startX = e.clientX;
      this.startY = e.clientY;
      this.startPanX = this.panX;
      this.startPanY = this.panY;
      this.canvas.classList.add('grabbing');
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!this.dragging) return;
      this.panX = this.startPanX + (e.clientX - this.startX);
      this.panY = this.startPanY + (e.clientY - this.startY);
      this.applyTransform();
    });
    window.addEventListener('mouseup', () => {
      this.dragging = false;
      this.canvas?.classList.remove('grabbing');
    });

    // Space key for grab cursor hint
    document.addEventListener('keydown', (e) => {
      if (e.key === ' ' && this.overlay.classList.contains('active')) {
        e.preventDefault();
        this.spaceDown = true;
        this.canvas.classList.add('space-grab');
      }
      if (e.key === 'Escape') this.close();
    });
    document.addEventListener('keyup', (e) => {
      if (e.key === ' ') { this.spaceDown = false; this.canvas?.classList.remove('space-grab'); }
    });

    // Click backdrop to close (only if not dragged)
    this.canvas.addEventListener('click', (e) => {
      if (e.target === this.canvas && Math.abs(e.clientX - this.startX) < 3 && Math.abs(e.clientY - this.startY) < 3) {
        // Don't close when clicking on the SVG content area
      }
    });
  },

  open(svgHtml) {
    this.init();
    this.wrapper.innerHTML = svgHtml;
    const svg = this.wrapper.querySelector('svg');
    if (svg) {
      svg.removeAttribute('height');
      svg.removeAttribute('width');
      const vb = svg.getAttribute('viewBox');
      if (vb) {
        const p = vb.split(/[\s,]+/).map(Number);
        this.svgW = p[2] || 800;
        this.svgH = p[3] || 600;
      } else {
        this.svgW = 800; this.svgH = 600;
      }
      svg.style.width = this.svgW + 'px';
      svg.style.height = this.svgH + 'px';
    }
    this.overlay.classList.add('active');
    document.body.style.overflow = 'hidden';
    // Auto fit on open
    requestAnimationFrame(() => this.fitToView());
  },

  close() {
    if (this.overlay) this.overlay.classList.remove('active');
    document.body.style.overflow = '';
    this.dragging = false;
  },

  zoom(factor) {
    const rect = this.canvas.getBoundingClientRect();
    this.zoomAt(factor, rect.width / 2, rect.height / 2);
  },

  zoomAt(factor, cx, cy) {
    const oldScale = this.scale;
    this.scale = Math.max(0.1, Math.min(10, this.scale * factor));
    const ratio = this.scale / oldScale;
    this.panX = cx - ratio * (cx - this.panX);
    this.panY = cy - ratio * (cy - this.panY);
    this.applyTransform();
  },

  fitToView() {
    const rect = this.canvas.getBoundingClientRect();
    const padX = 60, padY = 60;
    const scaleX = (rect.width - padX) / this.svgW;
    const scaleY = (rect.height - padY) / this.svgH;
    this.scale = Math.min(scaleX, scaleY, 2);
    this.panX = (rect.width - this.svgW * this.scale) / 2;
    this.panY = (rect.height - this.svgH * this.scale) / 2;
    this.applyTransform();
  },

  resetZoom() {
    const rect = this.canvas.getBoundingClientRect();
    this.scale = 1;
    this.panX = (rect.width - this.svgW) / 2;
    this.panY = (rect.height - this.svgH) / 2;
    this.applyTransform();
  },

  applyTransform() {
    this.wrapper.style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.scale})`;
    this.zoomLabel.textContent = Math.round(this.scale * 100) + '%';
  }
};

function openMermaidLightbox(svgHtml) { mermaidViewer.open(svgHtml); }
function closeMermaidLightbox() { mermaidViewer.close(); }

function copyCode(btn) {
  const wrapper = btn.closest('.code-block-wrapper');
  const pre = wrapper ? wrapper.querySelector('pre') : btn.parentElement.querySelector('pre');
  if (!pre) return;
  const text = pre.textContent;
  const origHTML = btn.innerHTML;
  function onSuccess() {
    btn.innerHTML = CHECK_SVG;
    btn.classList.add('copied');
    setTimeout(() => { btn.innerHTML = origHTML; btn.classList.remove('copied'); }, 1500);
  }
  if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(onSuccess).catch(() => fallbackCopy(text, onSuccess));
  } else {
    fallbackCopy(text, onSuccess);
  }
}
function fallbackCopy(text, onSuccess) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); onSuccess(); }
  catch(e) { console.error('Copy failed'); }
  document.body.removeChild(ta);
}

function escapeHtml(s) {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}

function escapeAttr(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ═══════════════════════════════════════════════════════════════
// Sidebar
// ═══════════════════════════════════════════════════════════════
function toggleSidebar() {
  const sb = $("#sidebar");
  const overlay = $("#sidebar-overlay");
  if (window.innerWidth <= 640) {
    // Mobile: slide in/out
    sb.classList.toggle("open");
    overlay.classList.toggle("open");
  } else {
    // Desktop: collapse/expand
    document.body.classList.toggle("sidebar-collapsed");
  }
}

function closeSidebarMobile() {
  if (window.innerWidth <= 640) {
    $("#sidebar").classList.remove("open");
    $("#sidebar-overlay").classList.remove("open");
  }
}

// ═══════════════════════════════════════════════════════════════
// Modal
// ═══════════════════════════════════════════════════════════════
function openModal(title, bodyHtml) {
  $("#modal-title").textContent = title;
  $("#modal-body").innerHTML = bodyHtml;
  $("#modal-overlay").classList.add("open");
}

function closeModal() {
  $("#modal-overlay").classList.remove("open");
}

async function showLLMPanel() {
  if (!state.activeId) return openModal("LLM 切换", "<p style='color:#999'>请先创建或选择一个会话</p>");
  const llms = await api.get(`/api/sessions/${state.activeId}/llms`);
  if (!llms.length) return openModal("LLM 切换", "<p style='color:#999'>无可用 LLM</p>");
  const html = llms.map((l) => `
    <div class="llm-item ${l.current ? "current" : ""}" onclick="switchLLM(${l.index})">
      <span class="llm-name">[${l.index}] ${escapeHtml(l.name)}</span>
      ${l.current ? '<span class="llm-badge">● 当前</span>' : ""}
    </div>
  `).join("");
  openModal("LLM 切换", html);
  closeSidebarMobile();
}

async function switchLLM(idx) {
  if (!state.activeId) return;
  const result = await api.post(`/api/sessions/${state.activeId}/llm`, { index: idx });
  $("#llm-name").textContent = result.llm || "--";
  closeModal();
}

async function showHistoryPanel() {
  const history = await api.get("/api/history");
  if (!history.length) return openModal("历史恢复", "<p style='color:#999'>没有可恢复的历史会话</p>");
  const html = history.map((h, i) => {
    const ago = formatAgo(h.mtime);
    return `
      <div class="history-item" data-history-idx="${i}">
        <div class="history-meta">${ago} · ${h.rounds} 轮 · ${escapeHtml(h.filename)}</div>
        <div class="history-preview">${escapeHtml(h.preview || "（无法预览）")}</div>
      </div>
    `;
  }).join("");
  openModal("历史恢复", html);
  // Use event delegation — avoids inline onclick with Windows backslash paths
  window._historyPaths = history.map(h => h.path);
  $(".modal-body").addEventListener("click", function handler(e) {
    const item = e.target.closest("[data-history-idx]");
    if (!item) return;
    const idx = parseInt(item.dataset.historyIdx);
    restoreHistory(window._historyPaths[idx]);
    $(".modal-body").removeEventListener("click", handler);
  });
  closeSidebarMobile();
}

async function restoreHistory(path) {
  if (!state.activeId) {
    const sess = await api.post("/api/sessions");
    state.sessions.unshift(sess);
    state.activeId = sess.id;
    renderSessionList();
  }
  const result = await api.post(`/api/sessions/${state.activeId}/restore`, { path });
  closeModal();
  appendMessage("assistant", result.message || result.error);
  scrollBottom();
}

// ═══════════════════════════════════════════════════════════════
// Settings Panel
// ═══════════════════════════════════════════════════════════════
function showSettingsPanel() {
  const msgSize = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--msg-font-size')) || 16;
  const uiZoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
  const zoomPct = Math.round(uiZoom * 100);
  const html = `
    <div style="padding:4px 0">
      <!-- Message font size -->
      <label style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <span style="font-weight:500;color:var(--text)">💬 对话字体</span>
        <span id="msg-size-val" style="color:var(--text-muted);font-family:var(--font-mono);font-size:13px">${msgSize}px</span>
      </label>
      <input type="range" id="msg-size-slider" min="12" max="24" step="1" value="${msgSize}"
        style="width:100%;accent-color:var(--accent);cursor:pointer"
        oninput="setFontSize('msg', this.value)">
      <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted);margin-top:4px;margin-bottom:20px">
        <span>12px</span><span>16px 默认</span><span>24px</span>
      </div>

      <!-- UI zoom -->
      <label style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <span style="font-weight:500;color:var(--text)">🖥️ 界面缩放</span>
        <span id="ui-zoom-val" style="color:var(--text-muted);font-family:var(--font-mono);font-size:13px">${zoomPct}%</span>
      </label>
      <input type="range" id="ui-zoom-slider" min="80" max="130" step="5" value="${zoomPct}"
        style="width:100%;accent-color:var(--accent);cursor:pointer"
        oninput="setFontSize('ui', this.value)">
      <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted);margin-top:4px;margin-bottom:16px">
        <span>80%</span><span>100% 默认</span><span>130%</span>
      </div>

      <button onclick="resetFontSizes()" style="width:100%;padding:8px;border:1px solid var(--border);border-radius:var(--radius-sm);background:none;cursor:pointer;color:var(--text-muted);font-family:var(--font);font-size:13px;transition:all var(--transition)" onmouseover="this.style.background='var(--bg-card)'" onmouseout="this.style.background='none'">
        ↺ 恢复默认
      </button>
    </div>
  `;
  openModal("⚙️ 设置", html);
}

function setFontSize(type, val) {
  if (type === 'msg') {
    const size = parseInt(val);
    document.documentElement.style.setProperty('--msg-font-size', size + 'px');
    localStorage.setItem('ga-font-size', size);
    const label = $("#msg-size-val");
    if (label) label.textContent = size + 'px';
  } else {
    const zoom = parseInt(val) / 100;
    document.documentElement.style.setProperty('--ui-zoom', zoom);
    localStorage.setItem('ga-ui-zoom', zoom);
    const label = $("#ui-zoom-val");
    if (label) label.textContent = parseInt(val) + '%';
  }
}

function resetFontSizes() {
  setFontSize('msg', 16);
  setFontSize('ui', 100);
  const msgSlider = $("#msg-size-slider");
  const uiSlider = $("#ui-zoom-slider");
  if (msgSlider) msgSlider.value = 16;
  if (uiSlider) uiSlider.value = 100;
}

function formatAgo(ts) {
  const d = Math.floor(Date.now() / 1000 - ts);
  if (d < 60) return `${d}秒前`;
  if (d < 3600) return `${Math.floor(d / 60)}分前`;
  if (d < 86400) return `${Math.floor(d / 3600)}小时前`;
  return `${Math.floor(d / 86400)}天前`;
}

// ═══════════════════════════════════════════════════════════════
// Input
// ═══════════════════════════════════════════════════════════════
function handleInputKey(e) {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage();
  }
}

function autoResize(el) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 120) + "px";
  updateSendBtn();
}

// ═══════════════════════════════════════════════════════════════
// Desktop Pet & Autonomous Mode
// ═══════════════════════════════════════════════════════════════
async function launchPet() {
  try {
    await api.post("/api/pet/launch");
    closeSidebarMobile();
  } catch (e) {
    alert("启动桌面宠物失败: " + e.message);
  }
}

async function toggleAutonomous() {
  if (!state.activeId) return alert("请先创建或选择一个会话");
  try {
    const result = await api.post(`/api/sessions/${state.activeId}/autonomous`);
    updateAutonomousUI(result.enabled);
  } catch (e) {
    alert("切换自主模式失败: " + e.message);
  }
}

function updateAutonomousUI(enabled) {
  const icon = $("#autonomous-icon");
  const label = $("#autonomous-label");
  const monAuto = $("#mon-auto");
  if (enabled) {
    icon.textContent = "🟢";
    label.textContent = "停止自主行动";
    if (monAuto) monAuto.textContent = "开";
  } else {
    icon.textContent = "🔴";
    label.textContent = "启用自主行动";
    if (monAuto) monAuto.textContent = "关";
  }
}

function formatIdleTime(seconds) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

// ═══════════════════════════════════════════════════════════════
// Init
// ═══════════════════════════════════════════════════════════════
(async function init() {
  await loadSessions();
  if (state.sessions.length === 0) {
    showWelcome();
  } else {
    switchSession(state.sessions[0].id);
  }

  // Input listener
  $("#chat-input").addEventListener("input", () => updateSendBtn());

  // Poll session status every 3s
  setInterval(async () => {
    if (!state.activeId) return;
    try {
      const st = await api.get(`/api/sessions/${state.activeId}/status`);
      const sess = state.sessions.find((s) => s.id === state.activeId);
      if (sess) sess.status = st.status;
      renderSessionList();

      // Top bar
      $("#llm-name").textContent = st.llm || "--";

      // Top bar running indicator (server-side state)
      const runInd = $("#running-indicator");
      const stopBtn = $("#stop-btn");
      if (st.is_running || state.streaming) {
        if (runInd) runInd.style.display = "inline-flex";
        if (stopBtn) stopBtn.style.display = "inline-block";
      } else {
        if (runInd) runInd.style.display = "none";
        if (stopBtn) stopBtn.style.display = "none";
      }

      // Status monitor panel
      const monLlm = $("#mon-llm");
      const monStatus = $("#mon-status");
      const monIdle = $("#mon-idle");
      if (monLlm) monLlm.textContent = st.llm ? `#${st.llm_no ?? 0}` : "--";
      if (monLlm) monLlm.title = st.llm || "";
      if (monStatus) {
        monStatus.textContent = st.is_running ? "运行中" : "空闲";
        monStatus.style.color = st.is_running ? "#e67e22" : "#2ecc71";
      }
      if (monIdle) monIdle.textContent = formatIdleTime(st.idle_seconds || 0);

      // Autonomous state
      updateAutonomousUI(st.autonomous);

      // Footer
      const footer = state.streaming ? "streaming..." : `sessions: ${state.sessions.length}`;
      $("#footer-status").textContent = `port: 5244 | ${footer}`;
    } catch (e) { /* offline */ }
  }, 3000);
})();

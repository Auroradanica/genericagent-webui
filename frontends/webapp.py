"""GenericAgent Web Frontend — Flask backend with multi-session support.

Usage:
    python frontends/webapp.py              # browser mode (http://localhost:5244)
    python frontends/webapp.py --desktop    # pywebview desktop window (phone-sized)
"""
import argparse, atexit, json, os, queue, re, sys, threading, time, uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from agentmain import GeneraticAgent
from chatapp_common import clean_reply, extract_files, strip_files, HELP_TEXT, format_restore
from continue_cmd import handle_frontend_command as _handle_continue, reset_conversation

try:
    from flask import Flask, Response, jsonify, request, send_from_directory
except ImportError:
    print("Please install Flask: pip install flask"); sys.exit(1)

try:
    from flask_socketio import SocketIO, emit
except ImportError:
    print("Please install flask-socketio: pip install flask-socketio"); sys.exit(1)

# ── paths ──
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(SCRIPT_DIR, "web")
PROJECT_ROOT = os.path.dirname(SCRIPT_DIR)
PORT = 5244

# ── Suppress noisy request logs (match original project's clean output) ──
import logging
logging.getLogger("werkzeug").setLevel(logging.ERROR)
logging.getLogger("engineio.server").setLevel(logging.ERROR)
logging.getLogger("socketio.server").setLevel(logging.ERROR)


# ═══════════════════════════════════════════════════════════════════════
# Session Manager
# ═══════════════════════════════════════════════════════════════════════
class Session:
    def __init__(self, sid):
        self.id = sid
        self.agent = GeneraticAgent()
        self.agent.verbose = True
        self.thread = threading.Thread(target=self.agent.run, daemon=True)
        self.thread.start()
        self.messages = []          # [{role, content, ts}]
        self.title = "New Chat"
        self.created_at = time.time()
        self.last_reply_time = time.time()
        self.autonomous = False
        self.active_dq = None       # current display_queue if streaming

    @property
    def status(self):
        return "running" if self.agent.is_running else "idle"

    def to_dict(self, include_messages=False):
        try:
            llm = self.agent.get_llm_name() if self.agent.llmclient and not isinstance(self.agent.llmclient, dict) else None
        except Exception:
            llm = None
        d = {
            "id": self.id,
            "title": self.title,
            "status": self.status,
            "created_at": self.created_at,
            "llm": llm,
            "message_count": len(self.messages),
        }
        if include_messages:
            d["messages"] = self.messages
        return d


class SessionManager:
    def __init__(self):
        self.sessions: dict[str, Session] = {}
        self._lock = threading.Lock()

    def create(self) -> Session:
        sid = uuid.uuid4().hex[:8]
        sess = Session(sid)
        with self._lock:
            self.sessions[sid] = sess
        return sess

    def get(self, sid) -> Session | None:
        return self.sessions.get(sid)

    def delete(self, sid):
        with self._lock:
            sess = self.sessions.pop(sid, None)
        if sess:
            sess.agent.abort()

    def list_all(self):
        with self._lock:
            return [s.to_dict() for s in sorted(
                self.sessions.values(), key=lambda s: s.created_at, reverse=True)]


mgr = SessionManager()


# ═══════════════════════════════════════════════════════════════════════
# Flask App
# ═══════════════════════════════════════════════════════════════════════
app = Flask(__name__, static_folder=WEB_DIR, static_url_path="/static")
socketio = SocketIO(app, cors_allowed_origins="*", async_mode="threading")


# ── Disable caching for dev (ensures browser always loads latest JS/CSS) ──
@app.after_request
def add_no_cache(response):
    if request.path.startswith('/static/') or request.path == '/':
        response.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
        response.headers['Pragma'] = 'no-cache'
    return response


# ── Static files ──
@app.route("/")
def index():
    return send_from_directory(WEB_DIR, "index.html")


# ── Session CRUD ──
@app.route("/api/sessions", methods=["GET"])
def list_sessions():
    return jsonify(mgr.list_all())


@app.route("/api/sessions", methods=["POST"])
def create_session():
    sess = mgr.create()
    if sess.agent.llmclient is None:
        return jsonify({**sess.to_dict(), "warning": "⚠️ 未配置任何可用的 LLM 接口，请设置mykey.py"}), 201
    return jsonify(sess.to_dict()), 201


@app.route("/api/sessions/<sid>", methods=["GET"])
def get_session(sid):
    sess = mgr.get(sid)
    if not sess:
        return jsonify({"error": "not found"}), 404
    return jsonify(sess.to_dict(include_messages=True))


@app.route("/api/sessions/<sid>", methods=["DELETE"])
def delete_session(sid):
    mgr.delete(sid)
    return jsonify({"ok": True})


# Track which socket client is streaming which session
_socket_sessions: dict[str, str] = {}  # {client_sid: session_id}


# ── Chat (WebSocket) ──
@socketio.on("chat")
def ws_chat(data):
    sid = data.get("session_id", "")
    message = (data.get("message") or "").strip()
    sess = mgr.get(sid)
    if not sess:
        emit("error", {"message": "session not found"}); return
    if not message:
        emit("error", {"message": "empty message"}); return

    # Update title from first message
    if sess.title == "New Chat":
        sess.title = message[:30] + ("..." if len(message) > 30 else "")

    sess.messages.append({"role": "user", "content": message, "ts": time.time()})

    # ── Slash commands (match stapp.py behavior) ──
    cmd = message.strip()
    op = cmd.split()[0].lower() if cmd.startswith('/') else None

    if op:
        reply = None
        if op == '/help':
            reply = HELP_TEXT
        elif op == '/status':
            llms = sess.agent.list_llms()
            cur_llm = next((n for _, n, c in llms if c), '—')
            reply = (f"📊 状态\n"
                     f"LLM: {cur_llm}\n"
                     f"运行中: {'是' if sess.agent.is_running else '否'}\n"
                     f"自主模式: {'开' if getattr(sess.agent, 'autonomous_enabled', False) else '关'}")
        elif op == '/stop':
            sess.agent.abort()
            reply = '⏹️ 已停止'
        elif op == '/new':
            reply = reset_conversation(sess.agent)
            sess.messages = [{"role": "user", "content": cmd, "ts": time.time()}]
        elif op == '/restore':
            try:
                restored_info, err = format_restore()
                if err:
                    reply = err
                else:
                    restored, fname, count = restored_info
                    sess.agent.abort()
                    sess.agent.history.extend(restored)
                    reply = f"✅ 已恢复 {count} 轮对话\n来源: {fname}\n(仅恢复上下文，请输入新问题继续)"
            except Exception as e:
                reply = f"❌ 恢复失败: {e}"
        elif op == '/continue':
            reply = _handle_continue(sess.agent, cmd)
        elif op == '/llm':
            parts = cmd.split()
            if len(parts) > 1:
                try:
                    sess.agent.next_llm(int(parts[1]))
                    reply = f"✅ 已切换到 [{sess.agent.llm_no}] {sess.agent.get_llm_name()}"
                except Exception:
                    reply = f"用法: /llm <0-{len(sess.agent.list_llms()) - 1}>"
            else:
                lines = [f"{'→' if cur else '  '} [{i}] {name}" for i, name, cur in sess.agent.list_llms()]
                reply = "LLMs:\n" + "\n".join(lines)

        if reply is not None:
            sess.messages.append({"role": "assistant", "content": reply, "ts": time.time()})
            emit("done", {"content": reply, "files": [], "title": sess.title, "session_id": sid})
            return

    # Notify desktop pet (matches stapp.py: agent._pet_req('state=walk'))
    if hasattr(sess.agent, '_pet_req') and not message.startswith('/'):
        sess.agent._pet_req('state=walk')

    # Abort any existing stream before starting a new one (prevent thread pile-up)
    if sess.active_dq:
        sess.agent.abort()
        sess.active_dq = None

    dq = sess.agent.put_task(message, source="user")
    sess.active_dq = dq
    client_sid = request.sid  # Flask-SocketIO's socket ID
    _socket_sessions[client_sid] = sid

    STREAM_TIMEOUT = 1800  # 30 minutes max

    def stream_task():
        start = time.time()
        got_done = False
        try:
            while True:
                # Total timeout — prevent infinite hang
                if time.time() - start > STREAM_TIMEOUT:
                    socketio.emit("error", {
                        "message": "⏰ 任务超时（30分钟），已自动终止",
                        "session_id": sid,
                    }, to=client_sid)
                    break
                try:
                    item = dq.get(timeout=0.5)
                except queue.Empty:
                    continue
                if "next" in item:
                    socketio.emit("update", {"content": item["next"], "session_id": sid}, to=client_sid)
                if "done" in item:
                    got_done = True
                    raw = item["done"]
                    files = extract_files(raw)
                    # Store raw text like stapp.py (fold_turns needs <summary> tags intact)
                    sess.messages.append({
                        "role": "assistant", "content": raw,
                        "files": files, "ts": time.time()
                    })
                    sess.last_reply_time = time.time()
                    # Send raw to frontend — client-side renderMarkdown handles fold_turns + tag cleanup
                    socketio.emit("done", {
                        "content": raw, "files": files,
                        "title": sess.title,
                        "session_id": sid,
                    }, to=client_sid)
                    break
        finally:
            # Abort the agent ONLY if:
            # 1. We didn't receive a normal 'done' (timeout/disconnect/error)
            # 2. Our dq is still the active one (no new task has replaced it)
            # This avoids the race condition where aborting kills a NEW task.
            if not got_done and sess.active_dq is dq:
                sess.agent.abort()
            if sess.active_dq is dq:
                sess.active_dq = None
            _socket_sessions.pop(client_sid, None)

    socketio.start_background_task(stream_task)


@socketio.on("disconnect")
def ws_disconnect():
    """Only abort the session owned by THIS disconnecting socket, not all sessions."""
    client_sid = request.sid
    session_id = _socket_sessions.pop(client_sid, None)
    if session_id:
        sess = mgr.get(session_id)
        if sess and sess.active_dq is not None:
            sess.agent.abort()
            sess.active_dq = None


@socketio.on("abort")
def ws_abort(data):
    sid = data.get("session_id", "")
    sess = mgr.get(sid)
    if sess:
        sess.agent.abort()
        emit("aborted", {"ok": True, "session_id": sid})


@app.route("/api/sessions/<sid>/status", methods=["GET"])
def session_status(sid):
    sess = mgr.get(sid)
    if not sess:
        return jsonify({"error": "not found"}), 404
    agent = sess.agent
    idle_sec = int(time.time() - sess.last_reply_time) if sess.last_reply_time else 0
    return jsonify({
        "status": sess.status,
        "llm": agent.get_llm_name() if agent.llmclient else None,
        "llm_no": getattr(agent, 'llm_no', 0),
        "is_running": agent.is_running,
        "idle_seconds": idle_sec,
        "autonomous": sess.autonomous,
    })


# ── Desktop Pet ──
@app.route("/api/pet/launch", methods=["POST"])
def launch_pet():
    """Launch desktop pet subprocess (same as original stapp.py)"""
    pet_script = os.path.join(SCRIPT_DIR, "desktop_pet_v2.pyw")
    if not os.path.exists(pet_script):
        pet_script = os.path.join(SCRIPT_DIR, "desktop_pet.pyw")
    if not os.path.exists(pet_script):
        return jsonify({"error": "pet script not found"}), 404
    kwargs = {"creationflags": 0x08} if sys.platform == "win32" else {}
    import subprocess
    subprocess.Popen([sys.executable, pet_script], **kwargs)

    # Hook pet into active sessions' agents
    from urllib.request import urlopen

    def _pet_req(q):
        def _do():
            try: urlopen(f"http://127.0.0.1:41983/?{q}", timeout=2)
            except Exception: pass
        threading.Thread(target=_do, daemon=True).start()

    for s in mgr.sessions.values():
        s.agent._pet_req = _pet_req
        if not hasattr(s.agent, "_turn_end_hooks"):
            s.agent._turn_end_hooks = {}
        from urllib.parse import quote
        def _pet_hook(ctx, _req=_pet_req):
            parts = [f"Turn {ctx.get('turn', '?')}"]
            if ctx.get("summary"): parts.append(ctx["summary"])
            if ctx.get("exit_reason"): parts.append("任务已完成")
            _req(f"msg={quote(chr(10).join(parts))}")
            if ctx.get("exit_reason"): _req("state=idle")
        s.agent._turn_end_hooks["pet"] = _pet_hook

    return jsonify({"ok": True})


# ── Autonomous Mode ──
_autonomous_thread = None

@app.route("/api/autonomous", methods=["GET"])
def get_autonomous():
    """Get autonomous mode state for all sessions"""
    states = {}
    for sid, sess in mgr.sessions.items():
        states[sid] = {
            "enabled": sess.autonomous,
            "idle_seconds": int(time.time() - sess.last_reply_time) if sess.last_reply_time else 0,
        }
    return jsonify(states)


@app.route("/api/sessions/<sid>/autonomous", methods=["POST"])
def toggle_autonomous(sid):
    sess = mgr.get(sid)
    if not sess:
        return jsonify({"error": "not found"}), 404
    data = request.get_json(silent=True) or {}
    sess.autonomous = data.get("enabled", not sess.autonomous)
    if sess.autonomous:
        _ensure_idle_monitor()
    return jsonify({"enabled": sess.autonomous})


def _ensure_idle_monitor():
    """Start global idle monitor thread if not running"""
    global _autonomous_thread
    if _autonomous_thread and _autonomous_thread.is_alive():
        return
    def _monitor():
        while True:
            time.sleep(10)
            try:
                now = time.time()
                for sid, sess in list(mgr.sessions.items()):
                    if not sess.autonomous:
                        continue
                    idle = now - sess.last_reply_time if sess.last_reply_time else 0
                    if idle > 1800 and not sess.agent.is_running:
                        print(f"[Idle Monitor] Session {sid} idle {int(idle)}s, injecting auto task...")
                        sess.agent.put_task(
                            "[AUTO]🤖 用户已经离开超过30分钟，作为自主智能体，请阅读自动化sop，执行自动任务。",
                            source="auto"
                        )
                        sess.last_reply_time = now  # Reset to avoid re-trigger
            except Exception as e:
                print(f"[Idle Monitor] Error: {e}")
    _autonomous_thread = threading.Thread(target=_monitor, daemon=True)
    _autonomous_thread.start()


# ── Reinject Tools (same as stapp.py's 重新注入工具) ──
@app.route("/api/sessions/<sid>/reinject_tools", methods=["POST"])
def reinject_tools(sid):
    sess = mgr.get(sid)
    if not sess:
        return jsonify({"error": "not found"}), 404
    agent = sess.agent
    if not agent.llmclient:
        return jsonify({"error": "no LLM client"}), 400
    agent.llmclient.last_tools = ''
    try:
        hist_path = os.path.join(SCRIPT_DIR, '..', 'assets', 'tool_usable_history.json')
        with open(hist_path, 'r', encoding='utf-8') as f:
            tool_hist = json.load(f)
        agent.llmclient.backend.history.extend(tool_hist)
        return jsonify({"message": f"已重新注入工具，追加了 {len(tool_hist)} 条示范记录"})
    except Exception as e:
        return jsonify({"message": f"注入工具示范失败: {e}"}), 500



@app.route("/api/sessions/<sid>/llms", methods=["GET"])
def list_llms(sid):
    sess = mgr.get(sid)
    if not sess or not sess.agent.llmclient:
        return jsonify([])
    return jsonify([{"index": i, "name": n, "current": c} for i, n, c in sess.agent.list_llms()])


@app.route("/api/sessions/<sid>/llm", methods=["POST"])
def switch_llm(sid):
    sess = mgr.get(sid)
    if not sess:
        return jsonify({"error": "not found"}), 404
    data = request.get_json(silent=True) or {}
    idx = data.get("index")
    if idx is not None:
        sess.agent.next_llm(int(idx))
    else:
        sess.agent.next_llm()
    return jsonify({"llm": sess.agent.get_llm_name(), "index": sess.agent.llm_no})


# ── History restore ──
@app.route("/api/history", methods=["GET"])
def list_history():
    try:
        from continue_cmd import list_sessions as ls
        sessions = ls(exclude_pid=os.getpid())
        result = []
        for path, mtime, preview, n_rounds in sessions[:20]:
            result.append({
                "path": path,
                "mtime": mtime,
                "preview": (preview or "")[:80],
                "rounds": n_rounds,
                "filename": os.path.basename(path),
            })
        return jsonify(result)
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/sessions/<sid>/restore", methods=["POST"])
def restore_history(sid):
    sess = mgr.get(sid)
    if not sess:
        return jsonify({"error": "not found"}), 404
    data = request.get_json(silent=True) or {}
    path = data.get("path", "")
    if not path or not os.path.isfile(path):
        return jsonify({"error": "invalid path"}), 400
    try:
        from continue_cmd import restore
        msg, is_full = restore(sess.agent, path)
        return jsonify({"message": msg, "full": is_full})
    except Exception as e:
        return jsonify({"error": str(e)}), 500


# ═══════════════════════════════════════════════════════════════════════
# Main
# ═══════════════════════════════════════════════════════════════════════
if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--desktop", action="store_true", help="Launch in desktop window (pywebview)")
    parser.add_argument("--port", type=int, default=PORT)
    args = parser.parse_args()

    if args.desktop:
        # Desktop mode: SocketIO in background, pywebview window
        flask_thread = threading.Thread(
            target=lambda: socketio.run(app, host="127.0.0.1", port=args.port,
                                        debug=False, use_reloader=False, allow_unsafe_werkzeug=True),
            daemon=True
        )
        flask_thread.start()
        time.sleep(1.5)

        try:
            import webview
        except ImportError:
            print("Please install pywebview: pip install pywebview"); sys.exit(1)

        import ctypes
        try:
            screen_w = ctypes.windll.user32.GetSystemMetrics(0)
        except Exception:
            screen_w = 1920
        win_w, win_h = 600, 900
        x_pos = screen_w - win_w - 20

        window = webview.create_window(
            title="GenericAgent",
            url=f"http://localhost:{args.port}",
            width=win_w, height=win_h,
            x=x_pos, y=80,
            resizable=True, text_select=True,
        )
        webview.start()
    else:
        # Browser mode
        print(f"\n  GenericAgent Web UI: http://localhost:{args.port}\n")
        socketio.run(app, host="0.0.0.0", port=args.port, debug=False, allow_unsafe_werkzeug=True)

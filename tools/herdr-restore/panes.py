#!/usr/bin/env python3
"""休眠／重開／刪除 topic pane，以及讓群組總管休眠。給 menu.sh 與 gui.py 呼叫（只用標準函式庫）。

  panes.py close <pane_id>          停掉 Claude、關 tab，把接回需要的資料存進紀錄檔
  panes.py reopen <紀錄 key>         照紀錄重開同名 tab，接回原對話
  panes.py delete <pane_id|紀錄 key|topic:<總管>:<topic 名>>
                                    關 pane、刪紀錄、解除綁定，並刪掉 Telegram 上的 topic（聊天紀錄會消失）
  panes.py close-master <總管>       總管休眠（bot 離線，tab 留著）＋它的角色 pane 一起休眠；「全部復原」會跳過它
  panes.py unmark-master <總管>      拿掉總管的休眠標記，並開回它休眠中的角色 pane（menu.sh 復原／強制重啟單一總管時呼叫）
  panes.py clear-roles <總管>        刪掉這個團隊所有角色 pane（在跑的與休眠中的）和它們的 Telegram topic，總管與 bot 保留
  panes.py list-closed              印出紀錄檔（JSON）
  panes.py wake <紀錄 key>           休眠中就接回（並在 topic 發「正在喚醒」），醒著就不動；印出 {"pane": …}
  panes.py send <topic|總管:topic> <文字> [--from-pane <pane>]
                                    送訊息給某個 topic pane，休眠中先喚醒（pane-report wake-send 呼叫）
  panes.py candidates               印出目前閒置 pane 的資料（給 tools/auto-sleep/sweeper.py 用，JSON）

選項：--auto（自動休眠用：關之前重查仍閒置、不強制結束）、--expect-seq <n>（Herdr 狀態計數變了就放棄）、
      --notify（reopen 時在 topic 發「正在喚醒」）、--dry-run
所有會改狀態的指令共用一把鎖（~/.claude/channels/herdr-sleep.lock），自動休眠、外掛喚醒、wake-send、手動按鈕不會互踩。

topic pane 有兩種：
  - 角色 pane：團隊總管 workspace 裡的 pane，topic 名＝tab 名（例：ChatOA 的「PM」）
  - 專案 Agent：Agents 群組 topic-bindings.json 綁定的 pane，topic 名＝專案 workspace 名
紀錄 key：「<總管名稱>:<topic 名>」。紀錄檔：~/.claude/channels/herdr-closed.json
"""
from __future__ import annotations

import fcntl
import json
import os
import signal
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HOME = Path.home()
CHANNELS = HOME / ".claude/channels"
MASTERS_FILE = Path(os.environ.get("HERDR_MASTERS_FILE", CHANNELS / "masters.json"))
REGISTRY = Path(os.environ.get("HERDR_MASTER_REGISTRY", CHANNELS / "masters"))
CLOSED_FILE = Path(os.environ.get("HERDR_CLOSED_FILE", CHANNELS / "herdr-closed.json"))
LOCK_FILE = Path(os.environ.get("HERDR_SLEEP_LOCK", CHANNELS / "herdr-sleep.lock"))
DRY_RUN = "--dry-run" in sys.argv
AUTO = "--auto" in sys.argv
NOTIFY = "--notify" in sys.argv
IDLE_STATES = ("idle", "done")
READY_TIMEOUT_MS = 90_000


def opt(name: str) -> str | None:
    """--name <值> 形式的選項。"""
    if name in sys.argv:
        i = sys.argv.index(name)
        if i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return None
ENV = dict(os.environ, PATH=f"{HOME}/.local/bin:{HOME}/.bun/bin:/opt/homebrew/bin:/usr/local/bin:" + os.environ.get("PATH", ""))


def log(msg: str) -> None:
    print(f"{datetime.now():%H:%M:%S} {msg}", flush=True)


def die(msg: str) -> None:
    log(f"❌ {msg}")
    sys.exit(1)


def herdr(*args: str) -> dict:
    out = subprocess.run(["herdr", *args], capture_output=True, text=True, env=ENV).stdout
    try:
        return json.loads(out or "{}")
    except json.JSONDecodeError:
        return {}


def read_json(p: Path, default):
    try:
        return json.loads(p.read_text())
    except Exception:
        return default


def write_json(p: Path, data) -> None:
    """原子寫入：寫到暫存檔再改名，中途當掉不會留下半個檔案。"""
    if DRY_RUN:
        return
    tmp = p.with_name(f"{p.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    tmp.chmod(0o600)
    tmp.replace(p)


def masters() -> list[dict]:
    return read_json(MASTERS_FILE, {}).get("masters", [])


def master_by_name(name: str) -> dict:
    m = next((m for m in masters() if m["name"] == name), None)
    if not m:
        die(f"清單裡沒有總管 {name}")
    return m  # type: ignore[return-value]


def default_master() -> dict:
    return next(m for m in masters() if m.get("default"))


def bindings_path() -> Path:
    return Path(default_master()["stateDir"]) / "topic-bindings.json"


def agents() -> list[dict]:
    return herdr("agent", "list").get("result", {}).get("agents", [])


def master_pane(m: dict, agent_rows: list[dict]) -> str | None:
    reg = read_json(REGISTRY / f"{m['name']}.json", {})
    sid, reg_pane = reg.get("session_id"), reg.get("pane_id")
    panes = [a["pane_id"] for a in agent_rows if sid and a.get("agent_session", {}).get("value") == sid]
    if reg_pane in panes:
        return reg_pane
    return panes[0] if panes else None


def workspace_by_label(label: str) -> str | None:
    for w in herdr("workspace", "list").get("result", {}).get("workspaces", []):
        if w.get("label") == label:
            return w.get("workspace_id")
    return None


def workspace_label(ws_id: str) -> str:
    for w in herdr("workspace", "list").get("result", {}).get("workspaces", []):
        if w.get("workspace_id") == ws_id:
            return w.get("label", "")
    return ""


def tab_info(ws_id: str, tab_id: str) -> dict:
    for t in herdr("tab", "list", "--workspace", ws_id).get("result", {}).get("tabs", []):
        if t["tab_id"] == tab_id:
            return t
    return {}


# ---------- 找出 pane 屬於哪個 topic ----------

def find_topic_pane(pane: str, rows: list[dict] | None = None, strict: bool = False) -> tuple[dict | None, str]:
    """pane 屬於哪個 topic；找不到時回 (None, 原因)。
    strict（自動休眠用）：角色 pane 必須對得上 Telegram 上真的存在的 topic，避免把團隊 workspace 裡的雜項 tab 當角色。"""
    rows = rows if rows is not None else agents()
    a = next((r for r in rows if r["pane_id"] == pane), None)
    if not a:
        return None, f"找不到 pane {pane} 裡的 agent"
    for m in masters():
        if master_pane(m, rows) == pane or read_json(REGISTRY / f"{m['name']}.json", {}).get("pane_id") == pane:
            return None, f"pane {pane} 是 {m['name']} 的總管；總管請用 close-master"
    # 專案 Agent：Agents 群組的綁定
    for chat, topics in read_json(bindings_path(), {}).get("chats", {}).items():
        for topic, b in topics.items():
            if b.get("pane") == pane:
                return {"kind": "topic", "master": default_master()["name"], "chat": chat, "topic": topic, "agent": a}, ""
    # 角色 pane：團隊總管 workspace 裡的 tab
    label = workspace_label(a["workspace_id"])
    for m in masters():
        if not m.get("default") and m.get("workspace") == label:
            tab = tab_info(a["workspace_id"], a["tab_id"])
            topic = tab.get("label", "?")
            if strict:
                known = read_json(Path(m["stateDir"]) / "topics.json", {}).get("chats", {}).get(str(m["groupId"]), {})
                if topic not in known:
                    return None, f"tab「{topic}」在 Telegram 上沒有同名 topic"
                if sum(1 for r in rows if r.get("tab_id") == a["tab_id"] and r.get("agent") == "claude") != 1:
                    return None, f"tab「{topic}」裡不只一個 Claude"
            return {"kind": "role", "master": m["name"], "chat": m["groupId"], "topic": topic, "agent": a}, ""
    return None, f"pane {pane} 不是任何群組的 topic pane"


def locate(pane: str, strict: bool = False) -> dict:
    t, why = find_topic_pane(pane, strict=strict)
    if not t:
        die(why)
    return t  # type: ignore[return-value]


def background_shells(pane: str) -> list[str]:
    """Claude 底下還在跑的背景 bash／Monitor（Claude 用 shell-snapshots 起 shell）。閒置時前景不會有這種程序。"""
    info = herdr("pane", "process-info", "--pane", pane).get("result", {}).get("process_info", {})
    return [p.get("cmdline", "")[:80] for p in info.get("foreground_processes", []) if "shell-snapshots" in (p.get("cmdline") or "")]


OPEN_ASK = ("queued", "pending", "awaiting_text", "reviewing")


def open_asks(pane: str) -> list[str]:
    """這個 pane 用按鈕問、使用者還沒答完的題目（Telegram 外掛的 asks.json，每個總管一份）。有就不休眠。"""
    out = []
    for m in masters():
        data = read_json(Path(m["stateDir"]) / "asks.json", {})
        asks = data.get("asks") if isinstance(data, dict) else None
        for r in (asks.values() if isinstance(asks, dict) else asks or []):
            if (r.get("route") or {}).get("pane") == pane and r.get("status") in OPEN_ASK:
                out.append(str(r.get("question", ""))[:60])
    return out


# ---------- 停程序 ----------

def stop_pane(pane: str, force: bool = True) -> bool:
    """停掉 pane 裡的 Claude；停得掉回 True。force=False（自動休眠）時不用 SIGKILL，停不掉就回 False。"""
    info = herdr("pane", "process-info", "--pane", pane).get("result", {}).get("process_info", {})
    fg, shell = info.get("foreground_process_group_id"), info.get("shell_pid")
    if not fg or fg == shell:
        return True
    log(f"  停掉 pane {pane} 裡的 Claude（pid {fg}）")
    if DRY_RUN:
        return True
    steps = ((signal.SIGTERM, 20), (signal.SIGKILL, 3)) if force else ((signal.SIGTERM, 20),)
    for sig, wait in steps:
        try:
            os.killpg(fg, sig)
        except ProcessLookupError:
            return True
        except PermissionError:
            os.kill(fg, sig)
        for _ in range(wait):
            time.sleep(1)
            cur = herdr("pane", "process-info", "--pane", pane).get("result", {}).get("process_info", {})
            if not cur.get("foreground_process_group_id") or cur.get("foreground_process_group_id") == cur.get("shell_pid"):
                return True
        if sig == signal.SIGTERM and force:
            log("  還沒停，強制結束")
    return False


# ---------- 鎖 ----------

_lock_fd = None


def acquire_lock(timeout: float = 180) -> None:
    """所有會改狀態的指令共用的跨程序鎖；同一個程序重複取不會卡住。"""
    global _lock_fd
    if _lock_fd is not None:
        return
    LOCK_FILE.parent.mkdir(parents=True, exist_ok=True)
    fd = open(LOCK_FILE, "a+")
    deadline = time.time() + timeout
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            _lock_fd = fd
            return
        except BlockingIOError:
            if time.time() > deadline:
                die(f"等鎖逾時（{LOCK_FILE}）：另一個休眠／喚醒動作還沒做完")
            time.sleep(0.5)


def claude_args(pane: str) -> list[str]:
    """沿用原本的啟動參數，拿掉 --resume／--continue（重開時再接 session）。"""
    info = herdr("pane", "process-info", "--pane", pane).get("result", {}).get("process_info", {})
    argv = next((p.get("argv") for p in info.get("foreground_processes", []) if p.get("argv0") == "claude" and p.get("argv")), ["claude"])
    out, skip = [], False
    for a in argv[1:]:
        if skip:
            skip = False
        elif a in ("--resume", "-r"):
            skip = True
        elif a not in ("--continue", "-c"):
            out.append(a)
    return out


def close_tab_or_pane(a: dict) -> None:
    if DRY_RUN:
        log(f"  [空跑] 會關掉 {a['pane_id']}")
        return
    if tab_info(a["workspace_id"], a["tab_id"]).get("pane_count", 1) <= 1:
        herdr("tab", "close", a["tab_id"])
    else:
        herdr("pane", "close", a["pane_id"])


# ---------- Telegram topic ----------

def bot_token(state: Path) -> str:
    try:
        for line in (state / ".env").read_text().splitlines():
            if line.startswith("TELEGRAM_BOT_TOKEN="):
                return line.split("=", 1)[1].strip()
    except OSError:
        pass
    return ""


def notify_wake(rec: dict) -> None:
    """在被喚醒的 pane 的 topic 發一行「正在喚醒」。"""
    notify_topic(rec, f"⏰ 正在喚醒「{rec['topic']}」，約 20 秒…")


def notify_sleep(rec: dict) -> None:
    """休眠完成後在它的 topic 發一行，讓人知道下一則訊息會慢一點。"""
    if rec.get("auto"):
        minutes = read_json(CHANNELS / "auto-sleep.json", {}).get("idleMinutes", 30)
        why = f"閒置超過 {minutes} 分鐘，已自動休眠以釋放記憶體"
    else:
        why = "已手動休眠"
    notify_topic(rec, f"💤「{rec['topic']}」{why}。在這裡打字就會叫醒它（約 20 秒）。")


def notify_topic(rec: dict, text: str) -> None:
    """在 pane 的 topic 發一行字。失敗只記 log，不擋休眠／喚醒。"""
    m = master_by_name(rec["master"])
    state = Path(m["stateDir"])
    thread = read_json(state / "topics.json", {}).get("chats", {}).get(str(rec["chat"]), {}).get(rec["topic"], {}).get("thread_id")
    token = bot_token(state)
    if not token or DRY_RUN:
        return
    params = {"chat_id": rec["chat"], "text": text}
    if thread:
        params["message_thread_id"] = thread
    try:
        urllib.request.urlopen(f"https://api.telegram.org/bot{token}/sendMessage",
                               urllib.parse.urlencode(params).encode(), timeout=15).read()
    except Exception as e:  # noqa: BLE001
        log(f"  ⚠️ topic 通知送不出去：{e}")


def delete_telegram_topic(master_name: str, chat: str, topic: str) -> None:
    m = master_by_name(master_name)
    state = Path(m["stateDir"])
    topics = read_json(state / "topics.json", {"chats": {}})
    entry = topics.get("chats", {}).get(chat, {}).get(topic)
    if not entry:
        log(f"  Telegram 上找不到 topic「{topic}」的紀錄，略過刪 topic")
        return
    token = bot_token(state)
    if DRY_RUN:
        log(f"  [空跑] 會刪掉 Telegram topic「{topic}」（thread {entry['thread_id']}）")
        return
    body = urllib.parse.urlencode({"chat_id": chat, "message_thread_id": entry["thread_id"]}).encode()
    try:
        with urllib.request.urlopen(f"https://api.telegram.org/bot{token}/deleteForumTopic", body, timeout=20) as r:
            ok = json.loads(r.read()).get("ok")
    except Exception as e:  # noqa: BLE001
        ok = False
        log(f"  ⚠️ 刪 Telegram topic 失敗：{e}")
    if ok:
        log(f"  已刪掉 Telegram topic「{topic}」")
    del topics["chats"][chat][topic]
    write_json(state / "topics.json", topics)


# ---------- 指令 ----------

def cmd_close(pane: str) -> None:
    t = locate(pane, strict=AUTO)
    a = t["agent"]
    m = master_by_name(t["master"])
    key = f"{t['master']}:{t['topic']}"
    rec = {
        "kind": t["kind"], "master": t["master"], "chat": t["chat"], "topic": t["topic"],
        "workspace": workspace_label(a["workspace_id"]), "tab": tab_info(a["workspace_id"], a["tab_id"]).get("label", t["topic"]),
        "cwd": a.get("foreground_cwd") or a.get("cwd"), "agent": a.get("name", ""),
        "session": a.get("agent_session", {}).get("value", ""), "args": claude_args(pane),
        "events_file": "" if m.get("default") else str(Path(m["stateDir"]) / "pane-events.jsonl"),
        "pane": pane, "closed_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    if AUTO:
        # 自動休眠：拿到鎖之後再確認一次，這段時間有人送訊息或它自己動了就放棄
        expect = opt("--expect-seq")
        if a.get("agent_status") not in IDLE_STATES:
            skip(f"{key} 狀態是 {a.get('agent_status')}，不休眠")
        if expect is not None and str(a.get("state_change_seq")) != expect:
            skip(f"{key} 剛有活動（狀態計數 {expect} → {a.get('state_change_seq')}），不休眠")
        if background_shells(pane):
            skip(f"{key} 還有背景工作在跑，不休眠")
        if open_asks(pane):
            skip(f"{key} 還有題目等使用者回答，不休眠")
    log(f"▶ 休眠 {key}（{pane}）")
    # 先存紀錄再關：中途當掉也叫得醒（closing=True 表示還在關，喚醒的人會等鎖）
    closed = read_json(CLOSED_FILE, {})
    closed[key] = dict(rec, closing=True, auto=AUTO)
    write_json(CLOSED_FILE, closed)
    if not stop_pane(pane, force=not AUTO):
        closed = read_json(CLOSED_FILE, {})
        closed.pop(key, None)
        write_json(CLOSED_FILE, closed)
        skip(f"{key} 的 Claude 20 秒內沒有正常結束，這輪放棄")
    close_tab_or_pane(a)
    closed = read_json(CLOSED_FILE, {})
    closed[key] = dict(rec, auto=AUTO)
    write_json(CLOSED_FILE, closed)
    notify_sleep(closed[key])
    log(f"  ✅ 已休眠，紀錄存在 {CLOSED_FILE.name}；按「重啟」會重開 tab「{rec['tab']}」接回原對話")


def skip(msg: str) -> None:
    """自動休眠放棄這一輪：結束碼 4，跟真的錯誤（1）分開。"""
    log(f"⏭ {msg}")
    sys.exit(4)


def cmd_reopen(key: str) -> str | None:
    closed = read_json(CLOSED_FILE, {})
    rec = closed.get(key) or die(f"沒有 {key} 的休眠紀錄")
    log(f"▶ 重開 {key}")
    if NOTIFY:
        notify_wake(rec)
    if rec["kind"] == "topic":
        b = read_json(bindings_path(), {}).get("chats", {}).get(rec["chat"], {}).get(rec["topic"], {})
        if b.get("pane") and b["pane"] != rec["pane"] and any(r["pane_id"] == b["pane"] for r in agents()):
            log(f"  外掛已經替這個 topic 開了新的 Agent（{b['pane']}），不重開舊對話；紀錄已移除")
            closed.pop(key)
            write_json(CLOSED_FILE, closed)
            return
    ws = workspace_by_label(rec["workspace"])
    args = list(rec["args"])
    if rec["kind"] == "topic" and "--append-system-prompt-file" not in args:
        # Herdr 重開機只用 claude --resume 接回，會掉角色檔；重開時補回外掛寫的角色檔
        agents_dir = Path(default_master()["stateDir"]) / "agents"
        role = next((f for f in (agents_dir / f"{rec['agent']}.md", agents_dir / f"{rec['agent']}-agent.md") if rec["agent"] and f.exists()), None)
        if role:
            args = ["--append-system-prompt-file", str(role), "--permission-mode", "auto"] + args
    args += ["--resume", rec["session"]] if rec["session"] else []
    env = ["--env", f"PANE_EVENTS_FILE={rec['events_file']}"] if rec.get("events_file") else []
    if DRY_RUN:
        where = f"workspace「{rec['workspace']}」" if ws else f"新建的 workspace「{rec['workspace']}」"
        log(f"  [空跑] 會在{where}開 tab「{rec['tab']}」，執行 claude {' '.join(args)}")
        return
    if ws:
        res = herdr("tab", "create", "--workspace", ws, "--cwd", rec["cwd"], "--label", rec["tab"], "--no-focus", *env)
        pane = next(iter(_find_key(res, "pane_id")), None)
    else:
        # 關掉最後一個 tab 時 Herdr 會連 workspace 一起關：重建 workspace，直接用它的第一個 pane
        log(f"  建立 workspace「{rec['workspace']}」")
        res = herdr("workspace", "create", "--cwd", rec["cwd"], "--label", rec["workspace"], "--no-focus", *env)
        pane = next(iter(_find_key(res, "pane_id")), None)
        tab = next(iter(_find_key(res, "tab_id")), None)
        if tab:
            herdr("tab", "rename", tab, rec["tab"])
    if not pane:
        die("開不出新 pane")
    time.sleep(2)
    started = False
    if rec["agent"]:
        r = subprocess.run(["herdr", "agent", "start", rec["agent"], "--kind", "claude", "--pane", pane, "--timeout", "90000", "--", *args],
                           capture_output=True, text=True, env=ENV)
        started = r.returncode == 0
    if not started:
        cmd = "claude " + " ".join(subprocess.list2cmdline([x]) if " " in x else x for x in args)
        herdr("pane", "run", pane, cmd)
    # 確認 Claude 真的可以輸入了，才改綁定、刪紀錄；沒起來就收掉新 tab、留著紀錄讓下次重試
    ready = subprocess.run(["herdr", "agent", "wait", pane, "--until", "idle", "--until", "done",
                            "--timeout", str(READY_TIMEOUT_MS)], capture_output=True, text=True, env=ENV).returncode == 0
    if not ready:
        row = next((r for r in agents() if r["pane_id"] == pane), None)
        if row:
            close_tab_or_pane(row)
        die(f"{key} 在 {READY_TIMEOUT_MS // 1000} 秒內沒有準備好，已收掉新 tab，紀錄保留，可再試一次")
    if rec["kind"] == "topic":
        bind = read_json(bindings_path(), {})
        entry = bind.setdefault("chats", {}).setdefault(rec["chat"], {}).get(rec["topic"])
        if entry:
            entry["pane"] = pane
            write_json(bindings_path(), bind)
    closed = read_json(CLOSED_FILE, {})
    closed.pop(key, None)
    write_json(CLOSED_FILE, closed)
    log(f"  ✅ 已在 {pane} 接回（tab「{rec['tab']}」）")
    return pane


def _find_key(obj, key):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k == key and isinstance(v, str):
                yield v
            else:
                yield from _find_key(v, key)
    elif isinstance(obj, list):
        for v in obj:
            yield from _find_key(v, key)


def cmd_delete(target: str) -> None:
    closed = read_json(CLOSED_FILE, {})
    if target.startswith("topic:"):  # 綁定還在但 pane 已不在的 topic，例：topic:agents:履歷寫手
        _, master, topic = target.split(":", 2)
        m = master_by_name(master)
        info = {"kind": "topic" if m.get("default") else "role", "master": master, "topic": topic,
                "chat": next((c for c, t in read_json(bindings_path(), {}).get("chats", {}).items() if topic in t), m["groupId"])}
    elif target in closed:
        info = dict(closed[target])
    else:
        t = locate(target)
        info = {k: t[k] for k in ("kind", "master", "chat", "topic")}
        log(f"▶ 刪除 {t['master']}:{t['topic']}（{target}）")
        stop_pane(target)
        close_tab_or_pane(t["agent"])
    key = f"{info['master']}:{info['topic']}"
    if key in closed:
        closed.pop(key)
        write_json(CLOSED_FILE, closed)
    if info["kind"] == "topic":
        bind = read_json(bindings_path(), {})
        if bind.get("chats", {}).get(info["chat"], {}).pop(info["topic"], None) is not None:
            write_json(bindings_path(), bind)
            log(f"  已解除 topic「{info['topic']}」的綁定")
    delete_telegram_topic(info["master"], info["chat"], info["topic"])
    log(f"  ✅ 已刪除 {key}")


def role_panes(m: dict, rows: list[dict]) -> list[str]:
    """團隊總管 workspace 裡、總管以外的 Claude pane（角色 pane）。Agents 群組沒有角色 pane。"""
    if m.get("default"):
        return []
    ws = workspace_by_label(m.get("workspace", ""))
    reg_pane = read_json(REGISTRY / f"{m['name']}.json", {}).get("pane_id")
    skip = {master_pane(m, rows), reg_pane}
    return [r["pane_id"] for r in rows if ws and r.get("workspace_id") == ws and r.get("agent") == "claude" and r["pane_id"] not in skip]


def cmd_close_master(name: str) -> None:
    """總管休眠：停掉總管（tab 留著），它底下的角色 pane 一起休眠。"""
    m = master_by_name(name)
    rows = agents()
    pane = master_pane(m, rows) or read_json(REGISTRY / f"{name}.json", {}).get("pane_id")
    roles = role_panes(m, rows)
    log(f"▶ 總管 {name} 休眠")
    if pane:
        stop_pane(pane)
    closed = read_json(CLOSED_FILE, {})
    closed[f"master:{name}"] = {"kind": "master", "master": name, "pane": pane,
                                "closed_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    write_json(CLOSED_FILE, closed)
    log(f"  ✅ 總管已休眠（bot 離線），tab 留在 {pane}；「全部復原」會跳過它")
    for r in roles:
        cmd_close(r)
    log(f"  按「{m.get('workspace', name)}」的［復原］會接回總管與 {len(roles)} 個角色" if roles else "  按［復原］會接回總管")


def cmd_unmark_master(name: str) -> None:
    """總管醒來：拿掉休眠標記，並把跟著它休眠的角色 pane 一起開回來。"""
    closed = read_json(CLOSED_FILE, {})
    if closed.pop(f"master:{name}", None) is not None:
        write_json(CLOSED_FILE, closed)
        log(f"  已取消 {name} 的休眠標記")
    for key, rec in list(closed.items()):
        if rec.get("master") == name and rec.get("kind") == "role":
            cmd_reopen(key)


def cmd_clear_roles(name: str) -> None:
    """清空角色：刪掉這個團隊所有角色 pane（在跑的與休眠中的）和它們的 Telegram topic，總管不動。"""
    m = master_by_name(name)
    if m.get("default"):
        die("Agents 群組沒有角色 pane；專案 topic 請一個個刪")
    live = role_panes(m, agents())
    sleeping = [k for k, r in read_json(CLOSED_FILE, {}).items() if r.get("master") == name and r.get("kind") == "role"]
    log(f"▶ 清空 {name} 的角色：在跑 {len(live)} 個、休眠中 {len(sleeping)} 個")
    for p in live:
        cmd_delete(p)
    for k in sleeping:
        cmd_delete(k)
    log(f"  ✅ 已清空 {len(live) + len(sleeping)} 個角色；總管與 bot 保留")


# ---------- 喚醒與傳話（外掛、pane-report wake-send 共用） ----------

def live_pane(master_name: str, topic: str, rows: list[dict] | None = None) -> str | None:
    """某個 topic 目前醒著的 pane。"""
    m = master_by_name(master_name)
    rows = rows if rows is not None else agents()
    alive = {r["pane_id"] for r in rows}
    if m.get("default"):
        for topics in read_json(bindings_path(), {}).get("chats", {}).values():
            b = topics.get(topic)
            if b and b.get("pane") in alive:
                return b["pane"]
        return None
    ws = workspace_by_label(m.get("workspace", ""))
    if not ws:
        return None
    tab = next((t for t in herdr("tab", "list", "--workspace", ws).get("result", {}).get("tabs", []) if t.get("label") == topic), None)
    if not tab:
        return None
    skip_panes = {master_pane(m, rows), read_json(REGISTRY / f"{m['name']}.json", {}).get("pane_id")}
    return next((r["pane_id"] for r in rows if r.get("tab_id") == tab["tab_id"] and r.get("agent") == "claude"
                 and r["pane_id"] not in skip_panes), None)


def resolve_key(target: str, from_pane: str | None) -> str:
    """「總管:topic」原樣用；只給 topic 名時，在呼叫者所在的群組裡找（團隊 workspace → 該團隊總管，否則 Agents 群組）。"""
    names = {m["name"] for m in masters()}
    if ":" in target and target.split(":", 1)[0] in names:
        return target
    master = default_master()["name"]
    if from_pane:
        label = workspace_label(from_pane.split(":")[0])
        team = next((m for m in masters() if not m.get("default") and m.get("workspace") == label), None)
        if team:
            master = team["name"]
    return f"{master}:{target}"


def wake(key: str) -> tuple[str, bool]:
    """回 (pane, 這次有沒有喚醒)。呼叫前要先拿鎖。"""
    global NOTIFY
    if key in read_json(CLOSED_FILE, {}):
        NOTIFY = True
        pane = cmd_reopen(key)
        if not pane:
            master, topic = key.split(":", 1)
            pane = live_pane(master, topic)
        if not pane:
            die(f"{key} 接回後找不到它的 pane")
        return pane, True  # type: ignore[return-value]
    master, topic = key.split(":", 1)
    pane = live_pane(master, topic)
    if not pane:
        die(f"找不到 {key}：沒有醒著的 pane，也沒有休眠紀錄")
    return pane, False  # type: ignore[return-value]


def cmd_wake(key: str) -> None:
    pane, woke = wake(key)
    print(json.dumps({"pane": pane, "woke": woke}, ensure_ascii=False))


def cmd_send(target: str, text: str) -> None:
    from_pane = opt("--from-pane")
    key = resolve_key(target, from_pane)
    pane, woke = wake(key)
    if from_pane == pane:
        die("不能用 wake-send 傳給自己")
    sender = ""
    if from_pane:
        rows = agents()
        me = next((r for r in rows if r["pane_id"] == from_pane), None)
        if me:
            sender = f"{workspace_label(me['workspace_id'])} {tab_info(me['workspace_id'], me['tab_id']).get('label', '?')}（{from_pane}）"
    body = f"【{sender or '另一個 pane'} 透過 wake-send 傳來】\n{text}"
    if DRY_RUN:
        log(f"  [空跑] 會送給 {pane}：{body[:80]}")
        return
    r = subprocess.run(["herdr", "agent", "prompt", pane, body], capture_output=True, text=True, env=ENV)
    if r.returncode != 0:
        die(f"送不進 {pane}：{(r.stderr or r.stdout).strip()}")
    print(json.dumps({"ok": True, "key": key, "pane": pane, "woke": woke}, ensure_ascii=False))


def transcript_mtime(session: str) -> float | None:
    if not session:
        return None
    hits = list((HOME / ".claude/projects").glob(f"*/{session}.jsonl"))
    return max((h.stat().st_mtime for h in hits), default=None)


def cmd_candidates() -> None:
    """每個 topic pane 的閒置相關資料，給 sweeper 判斷（不在這裡算時間，sweeper 自己記）。"""
    rows = agents()
    out = []
    for a in rows:
        if a.get("agent") != "claude":
            continue
        t, why = find_topic_pane(a["pane_id"], rows, strict=True)
        session = a.get("agent_session", {}).get("value", "")
        out.append({
            "pane": a["pane_id"], "key": f"{t['master']}:{t['topic']}" if t else None, "skip_reason": why or None,
            "status": a.get("agent_status"), "seq": a.get("state_change_seq"), "session": session,
            "transcript_mtime": transcript_mtime(session),
            "background": background_shells(a["pane_id"]) if t and a.get("agent_status") in IDLE_STATES else [],
            "open_asks": open_asks(a["pane_id"]) if t else [],
        })
    print(json.dumps(out, ensure_ascii=False, indent=2))


def main() -> None:
    flags_with_value = {"--expect-seq", "--from-pane"}
    args, skip_next = [], False
    for a in sys.argv[1:]:
        if skip_next:
            skip_next = False
        elif a in flags_with_value:
            skip_next = True
        elif a not in ("--dry-run", "--auto", "--notify"):
            args.append(a)
    if not args:
        print(__doc__)
        sys.exit(2)
    cmd, rest = args[0], args[1:]
    if cmd == "list-closed":
        print(json.dumps(read_json(CLOSED_FILE, {}), ensure_ascii=False, indent=2))
        return
    if cmd == "candidates":
        cmd_candidates()
        return
    if not rest:
        die("缺少對象")
    if not DRY_RUN:
        acquire_lock()
    if cmd == "send":
        if len(rest) < 2:
            die("用法：send <topic|總管:topic> <文字>")
        cmd_send(rest[0], rest[1])
        return
    {"close": cmd_close, "reopen": cmd_reopen, "delete": cmd_delete, "close-master": cmd_close_master,
     "unmark-master": cmd_unmark_master, "clear-roles": cmd_clear_roles, "wake": cmd_wake}.get(cmd, lambda _: die(f"不認得的指令 {cmd}"))(rest[0])


if __name__ == "__main__":
    main()

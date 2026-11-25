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

topic pane 有兩種：
  - 角色 pane：團隊總管 workspace 裡的 pane，topic 名＝tab 名（例：ChatOA 的「PM」）
  - 專案 Agent：Agents 群組 topic-bindings.json 綁定的 pane，topic 名＝專案 workspace 名
紀錄 key：「<總管名稱>:<topic 名>」。紀錄檔：~/.claude/channels/herdr-closed.json
"""
from __future__ import annotations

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
DRY_RUN = "--dry-run" in sys.argv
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

def locate(pane: str) -> dict:
    rows = agents()
    a = next((r for r in rows if r["pane_id"] == pane), None)
    if not a:
        die(f"找不到 pane {pane} 裡的 agent")
    for m in masters():
        if master_pane(m, rows) == pane:
            die(f"pane {pane} 是 {m['name']} 的總管；總管請用 close-master")
    # 專案 Agent：Agents 群組的綁定
    for chat, topics in read_json(bindings_path(), {}).get("chats", {}).items():
        for topic, b in topics.items():
            if b.get("pane") == pane:
                return {"kind": "topic", "master": default_master()["name"], "chat": chat, "topic": topic, "agent": a}
    # 角色 pane：團隊總管 workspace 裡的 tab
    label = workspace_label(a["workspace_id"])
    for m in masters():
        if not m.get("default") and m.get("workspace") == label:
            tab = tab_info(a["workspace_id"], a["tab_id"])
            return {"kind": "role", "master": m["name"], "chat": m["groupId"], "topic": tab.get("label", "?"), "agent": a}
    die(f"pane {pane} 不是任何群組的 topic pane")
    return {}


# ---------- 停程序 ----------

def stop_pane(pane: str) -> None:
    info = herdr("pane", "process-info", "--pane", pane).get("result", {}).get("process_info", {})
    fg, shell = info.get("foreground_process_group_id"), info.get("shell_pid")
    if not fg or fg == shell:
        return
    log(f"  停掉 pane {pane} 裡的 Claude（pid {fg}）")
    if DRY_RUN:
        return
    for sig, wait in ((signal.SIGTERM, 20), (signal.SIGKILL, 3)):
        try:
            os.killpg(fg, sig)
        except ProcessLookupError:
            return
        except PermissionError:
            os.kill(fg, sig)
        for _ in range(wait):
            time.sleep(1)
            cur = herdr("pane", "process-info", "--pane", pane).get("result", {}).get("process_info", {})
            if not cur.get("foreground_process_group_id") or cur.get("foreground_process_group_id") == cur.get("shell_pid"):
                return
        if sig == signal.SIGTERM:
            log("  還沒停，強制結束")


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

def delete_telegram_topic(master_name: str, chat: str, topic: str) -> None:
    m = master_by_name(master_name)
    state = Path(m["stateDir"])
    topics = read_json(state / "topics.json", {"chats": {}})
    entry = topics.get("chats", {}).get(chat, {}).get(topic)
    if not entry:
        log(f"  Telegram 上找不到 topic「{topic}」的紀錄，略過刪 topic")
        return
    token = ""
    for line in (state / ".env").read_text().splitlines():
        if line.startswith("TELEGRAM_BOT_TOKEN="):
            token = line.split("=", 1)[1].strip()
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
    t = locate(pane)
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
    log(f"▶ 休眠 {key}（{pane}）")
    stop_pane(pane)
    close_tab_or_pane(a)
    closed = read_json(CLOSED_FILE, {})
    closed[key] = rec
    write_json(CLOSED_FILE, closed)
    log(f"  ✅ 已休眠，紀錄存在 {CLOSED_FILE.name}；按「重啟」會重開 tab「{rec['tab']}」接回原對話")


def cmd_reopen(key: str) -> None:
    closed = read_json(CLOSED_FILE, {})
    rec = closed.get(key) or die(f"沒有 {key} 的休眠紀錄")
    log(f"▶ 重開 {key}")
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
    if rec["kind"] == "topic":
        bind = read_json(bindings_path(), {})
        entry = bind.setdefault("chats", {}).setdefault(rec["chat"], {}).get(rec["topic"])
        if entry:
            entry["pane"] = pane
            write_json(bindings_path(), bind)
    closed.pop(key)
    write_json(CLOSED_FILE, closed)
    log(f"  ✅ 已在 {pane} 接回（tab「{rec['tab']}」）")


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


def main() -> None:
    args = [a for a in sys.argv[1:] if a != "--dry-run"]
    if not args:
        print(__doc__)
        sys.exit(2)
    cmd, rest = args[0], args[1:]
    if cmd == "list-closed":
        print(json.dumps(read_json(CLOSED_FILE, {}), ensure_ascii=False, indent=2))
        return
    if not rest:
        die("缺少對象")
    {"close": cmd_close, "reopen": cmd_reopen, "delete": cmd_delete, "close-master": cmd_close_master,
     "unmark-master": cmd_unmark_master, "clear-roles": cmd_clear_roles}.get(cmd, lambda _: die(f"不認得的指令 {cmd}"))(rest[0])


if __name__ == "__main__":
    main()

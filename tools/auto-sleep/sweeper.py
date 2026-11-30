#!/usr/bin/env python3
"""閒置 topic pane 自動休眠（每 60 秒掃一次，純程式判斷，不經 LLM）。

  sweeper.py            掃一輪
  sweeper.py --loop     常駐，每 60 秒掃一輪；同一時間只會有一個（鎖檔 auto-sleep.pid），重複啟動會直接結束
                        由總管的 start.sh 在背景帶起來。不用 launchd：launchd 起的 python 讀不到 ~/Desktop（macOS 隱私權限）
  sweeper.py --report   印出觀察期間「本來會休眠」的紀錄摘要

判斷（全部要成立才休眠）：
  1. 是 topic pane（專案 Agent 或角色 pane），不是總管，不在 neverSleep 白名單
  2. Herdr 狀態是 idle 或 done，且狀態計數（state_change_seq）、session、pane 都沒變
  3. 上面的狀態已維持 idleMinutes 分鐘，且對話紀錄檔（transcript）也這麼久沒寫入
  4. 沒有背景 bash／Monitor 在跑
  5. 沒有用按鈕問、使用者還沒回答的題目（Telegram 外掛的 asks.json）
真的關之前，panes.py close --auto 會拿鎖再查一次，期間有人送訊息就放棄。

設定：~/.claude/channels/auto-sleep.json
  {"mode": "observe", "idleMinutes": 30, "neverSleep": ["demoshop:QA"]}
  mode：observe＝觀察（只把「本來會休眠」寫進 log，不關 pane）、on＝啟用、off＝關閉（完全不掃）
  復原視窗（tools/herdr-restore/gui.py）可以直接切換 mode、門檻與白名單。舊版的 "enabled": true/false 仍然認得。
狀態：~/.claude/channels/auto-sleep-state.json　log：~/.claude/channels/auto-sleep.log
"""
from __future__ import annotations

import fcntl
import json
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

HOME = Path.home()
CHANNELS = HOME / ".claude/channels"
CONFIG = Path(os.environ.get("AUTO_SLEEP_CONFIG", CHANNELS / "auto-sleep.json"))
STATE = Path(os.environ.get("AUTO_SLEEP_STATE", CHANNELS / "auto-sleep-state.json"))
LOG = Path(os.environ.get("AUTO_SLEEP_LOG", CHANNELS / "auto-sleep.log"))
PANES_PY = Path(__file__).resolve().parent.parent / "herdr-restore" / "panes.py"
ENV = dict(os.environ, PATH=f"{HOME}/.local/bin:{HOME}/.bun/bin:/opt/homebrew/bin:/usr/local/bin:" + os.environ.get("PATH", ""))
DEFAULT_CONFIG = {"mode": "observe", "idleMinutes": 30, "neverSleep": []}
MODES = ("observe", "on", "off")
IDLE_STATES = ("idle", "done")


def log(msg: str) -> None:
    with LOG.open("a") as f:
        f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S} {msg}\n")


def read_json(p: Path, default):
    try:
        return json.loads(p.read_text())
    except Exception:
        return default


def write_json(p: Path, data) -> None:
    tmp = p.with_name(f"{p.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    tmp.replace(p)


def load_config() -> dict:
    if not CONFIG.exists():
        write_json(CONFIG, DEFAULT_CONFIG)
    raw = read_json(CONFIG, {})
    cfg = {**DEFAULT_CONFIG, **raw}
    if "mode" not in raw and "enabled" in raw:
        cfg["mode"] = "on" if raw["enabled"] else "observe"
    if cfg["mode"] not in MODES:
        cfg["mode"] = "observe"
    return cfg


def candidates() -> list[dict]:
    r = subprocess.run(["python3", "-I", str(PANES_PY), "candidates"], capture_output=True, text=True, env=ENV, timeout=120)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip()[:300])
    return json.loads(r.stdout)


def sweep() -> None:
    cfg = load_config()
    if cfg["mode"] == "off":
        write_json(STATE, {})
        return
    threshold = float(cfg["idleMinutes"]) * 60
    never = set(cfg.get("neverSleep") or [])
    now = time.time()
    try:
        rows = candidates()
    except Exception as e:  # noqa: BLE001
        log(f"❌ 讀不到 pane 清單，這輪跳過：{e}")
        return
    old = read_json(STATE, {})
    new: dict = {}
    for c in rows:
        key = c.get("key")
        if not key or key in never:
            continue
        prev = old.get(key) or {}
        same = prev.get("pane") == c["pane"] and prev.get("session") == c["session"] and prev.get("seq") == c["seq"]
        if c["status"] not in IDLE_STATES or c["background"] or c.get("open_asks"):
            new[key] = {"pane": c["pane"], "session": c["session"], "seq": c["seq"], "idle_since": None}
            continue
        if same and prev.get("idle_since"):
            idle_since = prev["idle_since"]
        elif not prev:
            # 第一次看到：從對話紀錄最後寫入的時間起算，剛上線就能認出已經閒置很久的 pane
            idle_since = c.get("transcript_mtime") or now
        else:
            idle_since = now
        last_write = c.get("transcript_mtime") or 0
        idle_for = now - max(idle_since, last_write)
        # idle_from：真正開始閒置的時間（狀態與對話紀錄取較晚者），復原視窗用它算倒數
        entry = {"pane": c["pane"], "session": c["session"], "seq": c["seq"], "idle_since": idle_since,
                 "idle_from": max(idle_since, last_write), "reported": prev.get("reported") if same else False}
        new[key] = entry
        if idle_for < threshold:
            continue
        minutes = int(idle_for // 60)
        if cfg["mode"] == "observe":
            if not entry["reported"]:
                log(f"👀 [觀察] 本來會休眠 {key}（{c['pane']}，閒置 {minutes} 分）")
                entry["reported"] = True
            continue
        r = subprocess.run(["python3", "-I", str(PANES_PY), "close", c["pane"], "--auto", "--expect-seq", str(c["seq"])],
                           capture_output=True, text=True, env=ENV, timeout=300)
        out = (r.stdout + r.stderr).strip().splitlines()
        if r.returncode == 0:
            log(f"😴 已休眠 {key}（{c['pane']}，閒置 {minutes} 分）")
            new.pop(key, None)
        elif r.returncode == 4:
            log(f"⏭ 放棄休眠 {key}：{out[-1] if out else ''}")
        else:
            log(f"❌ 休眠 {key} 失敗：{out[-1] if out else r.returncode}")
    write_json(STATE, new)


def report() -> None:
    lines = LOG.read_text().splitlines() if LOG.exists() else []
    seen: dict[str, list[str]] = {}
    for line in lines:
        for tag in ("[觀察] 本來會休眠 ", "已休眠 "):
            if tag in line:
                key = line.split(tag, 1)[1].split("（", 1)[0]
                seen.setdefault(key, []).append(line[:16])
    if not seen:
        print("還沒有任何 pane 達到休眠條件")
        return
    for key, times in sorted(seen.items()):
        print(f"{key}：{len(times)} 次（最近 {times[-1]}）")


def loop() -> None:
    pid_file = CHANNELS / "auto-sleep.pid"
    fd = open(pid_file, "a+")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return  # 已經有一個在跑
    fd.seek(0)
    fd.truncate()
    fd.write(str(os.getpid()))
    fd.flush()
    log(f"▶ 常駐啟動（pid {os.getpid()}）")
    while True:
        try:
            sweep()
        except Exception as e:  # noqa: BLE001
            log(f"❌ 這輪出錯：{e}")
        time.sleep(60)


if __name__ == "__main__":
    if "--report" in sys.argv:
        report()
    elif "--loop" in sys.argv:
        loop()
    else:
        sweep()

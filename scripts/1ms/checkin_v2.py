#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
毫秒镜像 (1ms.run) 每日签到 v2 —— 2026-12 改版适配版

背景 (2026-12-24 核查):
  - 站点已改版: 登录改走 OIDC (mliev.login.wang), 鉴权用 cookie auth_token (JWT, 30天)
  - 每日签到必须过腾讯 TCaptcha 2.0 (dy 弹窗版, closed shadow DOM): 滑块拼图(1块+2个缺口, 只有1个缺口形状/内容
    与拼图块匹配) 或 图标按序点击 两种题型随机.
  - 旧 checkin.py (纯 urllib) 已完全失效.

本脚本做法 (浏览器实测可行):
  1. chromium(playwright, 有头+Xvfb) 打开签到页 (注入 auth_token cookie)
  2. 若今日已签 -> 通知并退出
  3. 点「立即签到」-> 截图 -> cv2 求解:
       - 在弹窗里定位验证码背景图 (投影法)
       - 左侧拼图块(白色描边, HSV) -> 取块内 patch
       - 暗区候选(局部暗度比) -> 每个候选做 TM_CCOEFF_NORMED 局部对齐打分 -> 分数最高者为正确缺口
       - dx = 缺口对齐位置 - 拼图块位置; 滑块把手中心取滑块区蓝色 » 连通块质心
       - 类人曲线拖动 (ease-out + 抖动)
  4. 若抽到「点击图标」题型 -> 刷新页面重开 (直到抽到滑块题)
  5. 成功/失败推送到 MS_WEBHOOK_URL (SEA2 机器人)

环境变量:
  MS_TOKEN / MS_TOKEN_FILE  登录态 (auth_token)。缺省读 /ql/data/1ms_token.txt
  MS_WEBHOOK_URL            推送地址 (可选)
  MS_LOG_FILE               日志文件 (可选, 默认 /ql/data/1ms_checkin.log)

用法:
  /usr/bin/python3 checkin_v2.py            # 正常签到
  /usr/bin/python3 checkin_v2.py --selftest # 只拉起一张验证码并求解, 校验 ticket 是否拿到 (不签到)
  /usr/bin/python3 checkin_v2.py --token XX # 指定 token (写回 token 文件)
"""

import os
import re
import sys
import json
import time
import base64
import random
import datetime
import subprocess
import urllib.request
import urllib.parse

import numpy as np
import cv2

CHECKIN_URL = "https://1ms.run/console/personal/benefits/check-in"
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/131.0.0.0 Safari/537.36")
CHROME = "/usr/bin/chromium"
PROF_DIR = "/ql/data/1ms_prof"
DISPLAY = ":99"


# ----------------------------------------------------------------------------
# 基础: env / log / push / token
# ----------------------------------------------------------------------------
def load_env_file():
    """青龙 task 不注入 Envs 也不 source env.sh, 手动解析 /ql/data/config/env.sh。"""
    for p in ("/ql/data/config/env.sh",
              os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "config", "env.sh")):
        if not os.path.exists(p):
            continue
        try:
            with open(p, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    line = line.strip()
                    if not line or line.startswith("#") or not line.startswith("export "):
                        continue
                    body = line[len("export "):].strip()
                    if "=" not in body:
                        continue
                    k, v = body.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip('"').strip("'")
                    if k and k not in os.environ:
                        os.environ[k] = v
        except Exception:
            pass


def log_path():
    lp = os.environ.get("MS_LOG_FILE", "").strip()
    if lp:
        return lp
    if os.path.isdir("/ql/data"):
        return "/ql/data/1ms_checkin.log"
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "checkin.log")


def log(msg):
    line = "[%s] %s" % (datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg)
    print(line, flush=True)
    try:
        with open(log_path(), "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def push(title, content, level="ok"):
    pushed = False
    for modname, fn in (("notify", "send"), ("sendNotify", "send")):
        try:
            mod = __import__(modname)
            getattr(mod, fn)(title, content)
            pushed = True
        except Exception:
            pass
    wh = os.environ.get("MS_WEBHOOK_URL", "").strip()
    if wh:
        try:
            data = json.dumps({"title": title, "content": content, "level": level}).encode("utf-8")
            req = urllib.request.Request(wh, data=data, headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.urlopen(req, timeout=10) as r:
                log("[推送] webhook HTTP %s" % r.status)
                pushed = True
        except Exception as e:
            log("[推送] webhook 失败 (已忽略): %s" % e)
    if not pushed:
        log("[推送] 未配置推送渠道, 仅本地日志。")


def token_file_path():
    tf = os.environ.get("MS_TOKEN_FILE", "").strip()
    if tf:
        return tf
    if os.path.isdir("/ql/data"):
        return "/ql/data/1ms_token.txt"
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), ".token")


def get_static_token():
    tp = token_file_path()
    if os.path.exists(tp):
        try:
            v = open(tp, "r", encoding="utf-8").read().strip()
            if v:
                return v
        except Exception:
            pass
    return os.environ.get("MS_TOKEN", "").strip()


def save_token(tok):
    try:
        with open(token_file_path(), "w", encoding="utf-8") as f:
            f.write(tok)
        log("token 已写入: %s" % token_file_path())
    except Exception as e:
        log("写 token 文件失败 (忽略): %s" % e)


# ----------------------------------------------------------------------------
# 验证码图像求解 (腾讯 TCaptcha dy 弹窗滑块)
# ----------------------------------------------------------------------------
def _longest(arr, gap=3):
    if len(arr) == 0:
        return None
    best = None
    st = arr[0]
    prev = arr[0]
    for r in list(arr[1:]) + [10 ** 9]:
        if r > prev + gap:
            if best is None or (prev - st) > (best[1] - best[0]):
                best = (int(st), int(prev))
            st = r
        prev = r
    return best


def locate_bg(img):
    """定位弹窗里验证码背景图矩形 (device px): (x, y, w, h)"""
    H, W = img.shape[:2]
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    S = hsv[:, :, 1].astype(int)
    V = hsv[:, :, 2].astype(int)
    nonwhite = ((S > 40) | (V < 200)).astype(np.uint8)
    bx0, bx1 = int(W * 0.32), int(W * 0.68)
    rowc = nonwhite[:, bx0:bx1].sum(axis=1)
    rows = np.where(rowc > (bx1 - bx0) * 0.6)[0]
    if len(rows) == 0:
        return None
    segs = []
    st = rows[0]
    prev = rows[0]
    for r in list(rows[1:]) + [10 ** 9]:
        if r > prev + 3:
            segs.append((int(st), int(prev)))
            st = r
        prev = r
    segs.sort(key=lambda s: s[1] - s[0], reverse=True)
    for (y0, y1) in segs:
        h = y1 - y0 + 1
        if not (150 <= h <= 430):
            continue
        sub = nonwhite[y0:y1 + 1, int(W * 0.25):int(W * 0.75)]
        colc = sub.sum(axis=0)
        cols = np.where(colc > h * 0.6)[0] + int(W * 0.25)
        if len(cols) == 0:
            continue
        seg = _longest(cols)
        if not seg:
            continue
        w = seg[1] - seg[0] + 1
        wr = w / float(h)
        if 1.3 <= wr <= 2.4 and 330 <= w <= 620:
            return (seg[0], y0, w, h)
    return None


def locate_bg_robust(img):
    """用高饱和彩色连通域定位验证码背景图 (2026-12 实测比投影法稳: 弹窗被暗色遮罩盖住时投影法会把
    整片灰页当成候选)。找不到返回 None。"""
    try:
        hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
        S = hsv[:, :, 1].astype(int)
        V = hsv[:, :, 2].astype(int)
        m = ((S > 55) & (V > 70)).astype(np.uint8) * 255
        m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
        n, lab, st, ce = cv2.connectedComponentsWithStats(m, 8)
        best = None
        for i in range(1, n):
            x, y, w, h, a = [int(v) for v in st[i]]
            if not (330 <= w <= 620 and 150 <= h <= 430):
                continue
            if not (1.3 <= w / float(max(1, h)) <= 2.4):
                continue
            if best is None or a > best[4]:
                best = (x, y, w, h, a)
        return None if best is None else (best[0], best[1], best[2], best[3])
    except Exception:
        return None


def locate_bg_any(img):
    """先鲁棒法, 再退回旧投影法"""
    return locate_bg_robust(img) or locate_bg(img)


def find_piece(bg):
    """左侧拼图块(白色描边) bbox (相对 bg 的 dev px)"""
    hsv = cv2.cvtColor(bg, cv2.COLOR_BGR2HSV)
    S = hsv[:, :, 1].astype(int)
    V = hsv[:, :, 2].astype(int)
    m = ((S < 80) & (V > 120)).astype(np.uint8) * 255
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    cnts, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    H, W = bg.shape[:2]
    cands = []
    for c in cnts:
        x, y, w, h = cv2.boundingRect(c)
        if 45 <= w <= 110 and 45 <= h <= 110 and x < W * 0.35:
            cands.append((x, y, w, h))
    if not cands:
        return None
    cands.sort(key=lambda t: -t[2] * t[3])
    return cands[0]


def _style_props(style):
    """解析内联 style: background-image url / background-position / background-size / width / height"""
    out = {}
    if not style:
        return out
    m = re.search(r"background-image\s*:\s*url\(\s*['\"]?([^'\")]+)", style)
    if m:
        out["url"] = m.group(1)
    for prop in ("background-position", "background-size"):
        m = re.search(prop + r"\s*:\s*([-\d.]+)px\s+([-\d.]+)px", style)
        if m:
            out[prop] = (float(m.group(1)), float(m.group(2)))
    for prop in ("width", "height"):
        m = re.search(r"(?<![-\w])" + prop + r"\s*:\s*([\d.]+)px", style)
        if m:
            out[prop] = float(m.group(1))
    return out


def captcha_assets(ctx, page):
    """从验证码 DOM (closed shadow) 取原始素材:
         verify-bg-img 的 background-image = 干净背景原图 (缺口剪影已烘焙在图里, 带白描边)
         fg-item 的 background-image = 拼图块 RGBA 精灵图 (alpha = 拼图形状)
       用 ctx.request.get 下载 (page 内 fetch 有 CORS)。返回 {"bg": ndarray, "sprite": ndarray, "fg_style": {...}, "err": str}"""
    out = {"bg": None, "sprite": None, "fg_style": {}, "err": ""}
    try:
        cdp = ctx.new_cdp_session(page)
        doc = cdp.send("DOM.getDocument", {"depth": -1, "pierce": True})
    except Exception as e:
        out["err"] = "cdp:" + str(e)[:60]
        return out
    found = {}

    def walk(n):
        attrs = n.get("attributes") or []
        amap = {}
        for i in range(0, len(attrs) - 1, 2):
            amap[attrs[i]] = attrs[i + 1]
        cls = amap.get("class") or ""
        if "tencent-captcha-dy__" in cls:
            parts = cls.replace("tencent-captcha-dy__", "").split()
            if "verify-bg-img" in parts and "bg" not in found:
                found["bg"] = amap.get("style") or ""
            if "fg-item" in parts and "fg" not in found:
                found["fg"] = amap.get("style") or ""
        for ch in n.get("children") or []:
            walk(ch)
        for sr in n.get("shadowRoots") or []:
            walk(sr)

    try:
        walk(doc["root"])
    except Exception:
        pass
    try:
        cdp.detach()
    except Exception:
        pass
    bgs = _style_props(found.get("bg", ""))
    fgs = _style_props(found.get("fg", ""))
    out["fg_style"] = fgs

    def dl(url):
        try:
            r = ctx.request.get(url, timeout=15000)
            if not r.ok:
                out["err"] += " http%s" % r.status
                return None
            return cv2.imdecode(np.frombuffer(r.body(), dtype=np.uint8), cv2.IMREAD_UNCHANGED)
        except Exception as e:
            out["err"] += " dl:" + str(e)[:50]
            return None

    if bgs.get("url"):
        img = dl(bgs["url"])
        if img is not None and img.ndim == 3:
            out["bg"] = img[:, :, :3].copy()
    if fgs.get("url"):
        sp = dl(fgs["url"])
        if sp is not None and sp.ndim == 3 and sp.shape[2] == 4:
            out["sprite"] = sp
    if out["bg"] is None or out["sprite"] is None:
        out["err"] = ("missing " + ("" if out["bg"] is not None else "bg ") + ("" if out["sprite"] is not None else "sprite") + " " + out["err"]).strip()
    return out


def _piece_tile(sprite, fg_style, bg_frac):
    """从 sprite 按 fg-item 的 background-position/size/width 裁出拼图块 tile:
       返回 {"mask": 紧致 alpha mask, "rgb": 同区域彩色, "off": (mask 在 tile 里的左上偏移), "tile": (tw, th)}"""
    sh, sw = sprite.shape[:2]
    bs = fg_style.get("background-size")
    scale = (bs[0] / float(sw)) if (bs and bs[0] > 0) else bg_frac
    if not scale or scale <= 0:
        scale = bg_frac
    wcss = fg_style.get("width") or 0.0
    hcss = fg_style.get("height") or 0.0
    if wcss <= 0 or hcss <= 0:
        return None
    pos = fg_style.get("background-position") or (0.0, 0.0)
    tw = int(round(wcss / scale)); th = int(round(hcss / scale))
    ox = int(round(-pos[0] / scale)); oy = int(round(-pos[1] / scale))
    if tw < 30 or th < 30:
        return None
    ox = max(0, min(sw - 1, ox)); oy = max(0, min(sh - 1, oy))
    tw = min(tw, sw - ox); th = min(th, sh - oy)
    tile = sprite[oy:oy + th, ox:ox + tw]
    mask = (tile[:, :, 3] > 128).astype(np.uint8)
    if int(mask.sum()) < 300:
        return None
    ys, xs = np.where(mask > 0)
    y0, y1, x0, x1 = int(ys.min()), int(ys.max()) + 1, int(xs.min()), int(xs.max()) + 1
    return {"mask": mask[y0:y1, x0:x1].copy(), "rgb": tile[y0:y1, x0:x1, :3].copy(),
            "off": (x0, y0), "tile": (tw, th)}


def solve_from_assets(assets, geom):
    """DOM 原图解法 (两步, 材料全来自 DOM 原始素材而非整页截图):
         1) 轮廓定位: 拼图块 alpha 边界环 对 bg 原图边缘图做相关 (matchTemplate TM_CCORR) -> 若干峰值候选 (两个缺口都会出现)
         2) 内容确认: 拼图块中心区域灰度 与 候选窗口做 TM_CCOEFF_NORMED (对整体明暗线性变化不变; 洞内是压暗的同内容)
            综合分 = 内容ncc x (环分/最高环分), 最高者为正确缺口; 对齐位置取内容对齐 (±1px)
       返回 (dx_css, dbg): dx_css = 拼图块需右移的 css px 数 (与人工/旧 CV 同语义)"""
    dbg = {"src": "asset"}
    if not assets:
        dbg["err"] = "no assets"
        return None, dbg
    bg_img = assets.get("bg"); sprite = assets.get("sprite")
    if bg_img is None or sprite is None:
        dbg["err"] = "assets missing: " + str(assets.get("err"))[:80]
        return None, dbg
    if not geom or not geom.get("bg") or not geom.get("piece"):
        dbg["err"] = "no geom"
        return None, dbg
    bgx, bgy, bgw, bgh = geom["bg"]
    pcx0, pcy0, pcw, pch = geom["piece"]
    if bgx < 0 or bgy < 0 or bgw < 80 or pcw < 20 or pcx0 < 0 or pcy0 < 0:
        dbg["err"] = "bad geom"
        return None, dbg
    H, W = bg_img.shape[:2]
    bg_frac = bgw / float(W)  # css per asset px (~0.4911)
    pt = _piece_tile(sprite, assets.get("fg_style") or {}, bg_frac)
    if not pt:
        dbg["err"] = "no piece tile"
        return None, dbg
    pm = pt["mask"]; prgb = pt["rgb"]; mox, moy = pt["off"]
    ph, pw = pm.shape
    cur_x = (pcx0 - bgx) / bg_frac + mox  # 拼图块 mask 紧致框左上角当前在 bg 素材坐标
    # --- 1) 轮廓定位 ---
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    ring = (cv2.dilate(pm, k) - cv2.erode(pm, k)).astype(np.float32)
    g = cv2.cvtColor(bg_img, cv2.COLOR_BGR2GRAY)
    gb = cv2.GaussianBlur(g, (3, 3), 0)
    gx = cv2.Sobel(gb, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gb, cv2.CV_32F, 0, 1, ksize=3)
    mag = np.sqrt(gx * gx + gy * gy)
    mag = np.clip(mag / (float(np.percentile(mag, 99)) + 1e-6), 0, 1).astype(np.float32)
    res = cv2.matchTemplate(mag, ring, cv2.TM_CCORR) / float(ring.sum())
    v = res.copy()
    peaks = []
    for _ in range(8):
        iy, ix = np.unravel_index(int(np.argmax(v)), v.shape)
        peaks.append((int(ix), int(iy), float(v[iy, ix])))
        v[max(0, iy - 28):iy + 29, max(0, ix - 28):ix + 29] = -1
    top_ring = max(peaks[0][2], 1e-6)
    # --- 2) 内容确认 ---
    pg = cv2.cvtColor(prgb, cv2.COLOR_BGR2GRAY).astype(np.float32)
    by0, by1 = int(ph * 0.18), int(ph * 0.82)
    bx0, bx1 = int(pw * 0.18), int(pw * 0.82)
    patch = pg[by0:by1, bx0:bx1].copy()
    cands = []
    dbg["cands"] = []
    for (cx, cy, sc) in peaks:
        if sc <= 0:
            break
        pad = 14
        wx0 = max(0, cx - pad); wy0 = max(0, cy - pad)
        wx1 = min(W, cx + pw + pad); wy1 = min(H, cy + ph + pad)
        win = g[wy0:wy1, wx0:wx1].astype(np.float32)
        if win.shape[0] < patch.shape[0] + 2 or win.shape[1] < patch.shape[1] + 2:
            continue
        r = cv2.matchTemplate(win, patch, cv2.TM_CCOEFF_NORMED)
        _, mx, _, ml = cv2.minMaxLoc(r)
        tx = wx0 + ml[0] - bx0; ty = wy0 + ml[1] - by0
        comb = float(mx) * (sc / top_ring)
        cands.append((comb, float(mx), sc, tx, ty))
        dbg["cands"].append({"ring": round(sc, 3), "ncc": round(float(mx), 3), "tl": [tx, ty]})
    if not cands:
        dbg["err"] = "no cand"
        return None, dbg
    cands.sort(key=lambda t: -t[0])
    comb, ncc, sc, tx, ty = cands[0]
    dbg["best"] = {"comb": round(comb, 3), "ncc": round(ncc, 3), "ring": round(sc, 3), "tl": [tx, ty]}
    if comb < 0.30:
        dbg["err"] = "low conf"
        return None, dbg
    dx_px = tx - cur_x
    dx_css = round(dx_px * bg_frac, 1)
    dbg["dx_px"] = round(dx_px, 1)
    return dx_css, dbg

def save_dbg(png, geom, assets, res, dbg, tag=""):
    """MS_SAVE_DBG=<dir> 时落盘本次截图/几何/素材/候选打分, 供离线复盘"""
    dd = os.environ.get("MS_SAVE_DBG", "").strip()
    if not dd:
        return
    try:
        os.makedirs(dd, exist_ok=True)
        base = os.path.join(dd, "%s_%d_%d" % (tag or "t", int(time.time()) % 100000, random.randint(0, 999)))
        with open(base + ".png", "wb") as f:
            f.write(png)
        meta = {"geom": geom, "res": res, "dbg": dbg,
                "fg_style": (assets or {}).get("fg_style"), "assets_err": (assets or {}).get("err")}
        with open(base + ".json", "w") as f:
            json.dump(meta, f, ensure_ascii=False)
        if assets:
            if assets.get("bg") is not None:
                cv2.imwrite(base + "_bg.png", assets["bg"])
            if assets.get("sprite") is not None:
                cv2.imwrite(base + "_fg.png", assets["sprite"])
    except Exception as e:
        log("[dbg] save fail: %s" % str(e)[:80])


def solve_from_bg(bg, piece_hint=None):
    """返回 (dx_dev, dbg) —— 正确缺口相对拼图块的水平位移 (device px)"""
    piece = find_piece(bg) or piece_hint
    if not piece:
        return None, {"err": "no piece"}
    x0, y0, w0, h0 = piece
    g = cv2.cvtColor(bg, cv2.COLOR_BGR2GRAY).astype(np.float32)
    pad = 12
    if w0 - 2 * pad < 16 or h0 - 2 * pad < 16:
        return None, {"err": "piece too small", "piece": piece}
    patch = g[y0 + pad:y0 + h0 - pad, x0 + pad:x0 + w0 - pad]
    mean = cv2.blur(g, (151, 151))
    ratio = g / (mean + 1)
    dm = (ratio < 0.62).astype(np.uint8)
    dm = cv2.morphologyEx(dm, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
    dm = cv2.morphologyEx(dm, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    n, lab, st, ce = cv2.connectedComponentsWithStats(dm, 8)
    H, W = g.shape
    cands = []
    for i in range(1, n):
        x, y, w, h, a = st[i]
        if a < 1200 or not (36 <= w <= 150 and 36 <= h <= 150):
            continue
        if not (x > x0 + w0 + 25 or x + w < x0 - 25):
            continue
        cands.append((int(x), int(y), int(w), int(h)))
    dbg = {"piece": piece, "cands": []}
    scored = []
    for (cx, cy, cw, ch) in cands:
        X1 = max(0, cx - 34); Y1 = max(0, cy - 34)
        X2 = min(W, cx + cw + 34); Y2 = min(H, cy + ch + 34)
        win = g[Y1:Y2, X1:X2]
        if win.shape[0] < patch.shape[0] + 4 or win.shape[1] < patch.shape[1] + 4:
            continue
        res = cv2.matchTemplate(win, patch, cv2.TM_CCOEFF_NORMED)
        _, mx, _, mxloc = cv2.minMaxLoc(res)
        ax = X1 + mxloc[0]; ay = Y1 + mxloc[1]
        scored.append((float(mx), ax, ay, (cx, cy, cw, ch)))
        dbg["cands"].append({"bbox": [cx, cy, cw, ch], "score": round(float(mx), 3), "align": [ax, ay]})
    if not scored:
        dbg["err"] = "no cands"
        return None, dbg
    scored.sort(key=lambda t: -t[0])
    best = scored[0]
    dx_dev = best[1] - (x0 + pad)
    dbg["best"] = [round(best[0], 3), best[1], best[2]]
    return dx_dev, dbg


def find_handle(img, bg_rect):
    """滑块把手中心 (蓝色 » 箭头最大连通块质心, 整页 dev px)"""
    x, y, w, h = bg_rect
    y0 = y + h
    y1 = min(img.shape[0], y0 + max(60, int(h * 0.5)))
    crop = img[y0:y1, x:x + w]
    b = crop[:, :, 0].astype(int)
    r = crop[:, :, 2].astype(int)
    mask = ((b - r > 25) & (b > 120)).astype(np.uint8)
    n, lab, st, ce = cv2.connectedComponentsWithStats(mask, 8)
    if n <= 1:
        return None
    best = max(range(1, n), key=lambda i: st[i][4])
    # 过滤: 把手块是实心蓝块 (高/宽都 >= 8), 排除贴在 bg 底边那一行 1px 高的蓝色背景残留
    ok = [i for i in range(1, n) if st[i][4] >= 40 and st[i][3] >= 8 and st[i][2] >= 8 and st[i][1] >= 2]
    if not ok:
        return None
    best = max(ok, key=lambda i: st[i][4])
    if st[best][4] < 60:
        return None
    ccx, ccy = ce[best]
    return (float(x + ccx), float(y0 + ccy))


def solve_png(png_bytes, geom=None, assets=None):
    """整页 png bytes -> dict(dx_css, handle_cx, handle_cy, target_x) 或 (None, dbg)
    geom: captcha_geom() 的结果 (可选); 给了就用 DOM 盒子, 拼图块找不到时用 fg-item 兜底
    assets: captcha_assets() 的结果 (可选); 有则优先走 DOM 原图形状匹配 (准确), 失败再退旧 CV"""
    arr = np.frombuffer(png_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        return None, {"err": "bad png"}
    H, W = img.shape[:2]
    dsf = H / 900.0
    bg_rect = None
    if geom and geom.get("bg"):
        g = geom["bg"]
        bg_rect = (int(round(g[0] * dsf)), int(round(g[1] * dsf)),
                   int(round(g[2] * dsf)), int(round(g[3] * dsf)))
        if bg_rect[0] < 0 or bg_rect[1] < 0 or bg_rect[0] + bg_rect[2] > W or bg_rect[1] + bg_rect[3] > H:
            bg_rect = None  # 验证码已关闭/动画中, DOM 盒子异常 -> 退回截图定位
    if not bg_rect:
        bg_rect = locate_bg_any(img)
    if not bg_rect:
        return None, {"err": "bg not found"}
    x, y, w, h = bg_rect
    dx_css = None
    dbg = {}
    if assets is not None:
        dxa, dba = solve_from_assets(assets, geom)
        dbg = dba
        if dxa is not None:
            dx_css = dxa
    if dx_css is None:
        piece_hint = None
        if geom and geom.get("piece"):
            p = geom["piece"]
            piece_hint = (int(round(p[0] * dsf)) - x, int(round(p[1] * dsf)) - y,
                          int(round(p[2] * dsf)), int(round(p[3] * dsf)))
        bg = img[y:y + h, x:x + w]
        dx_dev, dbg = solve_from_bg(bg, piece_hint)
        if dx_dev is None:
            return None, dbg
        dx_css = round(dx_dev / dsf, 1)
    # 把手中心: 优先 DOM box (准), 没了再从截图找蓝色箭头连通块
    hc = None
    if geom and geom.get("handle"):
        hd = geom["handle"]
        if hd[0] >= 0 and hd[1] >= 0 and hd[2] >= 20 and hd[3] >= 15:
            hc = ((hd[0] + hd[2] / 2.0) * dsf, (hd[1] + hd[3] / 2.0) * dsf)
    if not hc:
        hc = find_handle(img, bg_rect)
    if not hc:
        return None, {"err": "no handle", "bg": bg_rect}
    return {
        "dx_css": dx_css,
        "handle_cx": round(hc[0] / dsf, 1),
        "handle_cy": round(hc[1] / dsf, 1),
        "target_x": round(hc[0] / dsf + dx_css, 1),
        "bg_rect": [int(v) for v in bg_rect],
        "src": dbg.get("src", "cv"),
    }, dbg


# ----------------------------------------------------------------------------
# 人工过码 (QQ 内完成): 通过 SEA2 onems 插件 (13005) 发图给管理员私聊 → 等回复 → 执行
#   协议 (与 easyfrp 插件同构):
#     POST {base}/webhook/captcha  {imageBase64, task, hint} -> {ok, challengeId}
#     GET  {base}/webhook/captcha/result?id=<id>             -> {status: pending|answered, answer}
#   几何: 用 CDP 读 closed shadow DOM 节点盒子 (css px; 截图 = css * 1.5), 稳定不依赖 CV 定位。
#   答案约定 (图上刻度的数字 = 相对验证码图片左上角的 css 像素):
#     滑块题: 一个数字 = 正确缺口中心的 x (0~330)
#     点选题: x1,y1;x2,y2;... 依次点击的坐标 (x 0~330, y 0~235)
# ----------------------------------------------------------------------------
def manual_enabled():
    v = os.environ.get("MS_MANUAL", "1").strip().lower()
    return v not in ("0", "false", "off", "no")


def manual_base():
    return (os.environ.get("MS_MANUAL_WEBHOOK", "").strip() or "http://172.17.0.1:13005").rstrip("/")


def manual_wait_sec():
    try:
        return max(30, int(os.environ.get("MS_MANUAL_WAIT", "540") or 540))
    except Exception:
        return 540


def manual_rounds():
    try:
        return max(1, int(os.environ.get("MS_MANUAL_ROUNDS", "3") or 3))
    except Exception:
        return 3


def _alpha_line(dst, p1, p2, color=(255, 255, 255), alpha=0.55):
    ov = dst.copy()
    cv2.line(ov, p1, p2, color, 1)
    cv2.addWeighted(ov, alpha, dst, 1 - alpha, 0, dst)


def captcha_geom(ctx, page):
    """CDP 读 closed shadow DOM 节点盒子 (css px)。返回 dict:
       {type: slider|click|none, wrap, bg, piece, handle, confirm}  (每个 box = [x, y, w, h])
    """
    out = {"type": "none"}
    try:
        cdp = ctx.new_cdp_session(page)
        doc = cdp.send("DOM.getDocument", {"depth": -1, "pierce": True})
    except Exception as e:
        out["err"] = str(e)[:80]
        return out
    nodes = []

    def walk(n):
        attrs = n.get("attributes") or []
        amap = {}
        for i in range(0, len(attrs) - 1, 2):
            amap[attrs[i]] = attrs[i + 1]
        cls = amap.get("class") or ""
        if "tencent-captcha-dy__" in cls:
            nodes.append((n.get("nodeId"), cls))
        for ch in n.get("children") or []:
            walk(ch)
        for sr in n.get("shadowRoots") or []:
            walk(sr)

    try:
        walk(doc["root"])
    except Exception:
        pass

    def find(key):
        for nid, cls in nodes:
            parts = cls.replace("tencent-captcha-dy__", "").split()
            if key in parts:
                return nid
        return None

    errs = []

    def box(nid, key=""):
        if nid is None:
            return None
        try:
            bm = cdp.send("DOM.getBoxModel", {"nodeId": nid})
            q = bm["model"]["content"]
            xs = [q[0], q[2], q[4], q[6]]
            ys = [q[1], q[3], q[5], q[7]]
            w = max(xs) - min(xs)
            h = max(ys) - min(ys)
            if w < 2 or h < 2:
                errs.append("%s:tiny %.1fx%.1f" % (key, w, h))
                return None
            return [min(xs), min(ys), w, h]
        except Exception as e:
            errs.append("%s:%s" % (key, str(e)[:40]))
            return None

    click_wrap = box(find("click-type-wrap"))
    slider_wrap = box(find("slider-type-wrap"))
    if click_wrap:
        out["type"] = "click"
        out["wrap"] = click_wrap
        out["bg"] = box(find("image-area"))
        out["confirm"] = box(find("verify-confirm-btn"))
    elif slider_wrap:
        out["type"] = "slider"
        out["wrap"] = slider_wrap
        out["bg"] = box(find("image-area"))
        out["piece"] = box(find("fg-item"))
        out["handle"] = box(find("slider-block"))
    out["n_nodes"] = len(nodes)
    out["errs"] = errs[:5]
    out["wraps"] = [c.replace("tencent-captcha-dy__", "")[:40] for _, c in nodes if ("wrap" in c or "image-area" in c)][:6]
    try:
        cdp.detach()
    except Exception:
        pass
    return out


def annotate_captcha(png_bytes, geom, ctype):
    """按 DOM 几何截弹窗区 + 画细刻度尺 → 发 QQ 的人工过码图 (png bytes)。
    刻度数字 = 相对验证码图片(bg)左上角的 css 像素; 每 5 一小格, 每 10 一条线, 每 20 标数字。"""
    try:
        arr = np.frombuffer(png_bytes, dtype=np.uint8)
        img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if img is None:
            return png_bytes
        H, W = img.shape[:2]
        dsf = H / 900.0
        wx, wy, ww, wh = geom["wrap"]
        bx, by, bw, bh = geom["bg"]
        x0 = max(0, int(wx * dsf) - 8)
        y0 = max(0, int(wy * dsf) - 8)
        x1 = min(W, int((wx + ww) * dsf) + 8)
        y1 = min(H, int((wy + wh) * dsf) + 8)
        crop = img[y0:y1, x0:x1].copy()
        ch, cw = crop.shape[:2]
        band_t = 58
        band_l = 58 if ctype == "click" else 0
        canvas = np.full((ch + band_t, cw + band_l, 3), 255, np.uint8)
        canvas[band_t:, band_l:] = crop
        ox = bx * dsf - x0 + band_l
        oy = by * dsf - y0 + band_t
        bw_d = bw * dsf
        bh_d = bh * dsf

        def put(txt, cx, byy, scale=0.42, col=(20, 20, 20), thick=1):
            twv = cv2.getTextSize(txt, cv2.FONT_HERSHEY_SIMPLEX, scale, thick)[0][0]
            cv2.putText(canvas, txt, (int(cx - twv / 2), int(byy)),
                        cv2.FONT_HERSHEY_SIMPLEX, scale, col, thick, cv2.LINE_AA)

        us = list(range(0, int(bw) + 1, 5))
        if us[-1] != int(bw):
            us.append(int(bw))
        for u in us:
            X = int(round(ox + u * dsf))
            if u % 50 == 0:
                ln = 26
            elif u % 20 == 0:
                ln = 17
            elif u % 10 == 0:
                ln = 11
            else:
                ln = 6
            cv2.line(canvas, (X, band_t - ln), (X, band_t - 1), (40, 40, 40), 1)
            if u % 20 == 0:
                put(str(u), X, band_t - 30)
        for u in range(0, int(bw) + 1, 10):
            X = int(round(ox + u * dsf))
            _alpha_line(canvas, (X, int(oy)), (X, int(oy + bh_d)), alpha=0.5 if u % 50 == 0 else 0.22)
        if ctype == "click":
            vs = list(range(0, int(bh) + 1, 5))
            if vs[-1] != int(bh):
                vs.append(int(bh))
            for v in vs:
                Y = int(round(oy + v * dsf))
                if v % 50 == 0:
                    ln = 26
                elif v % 20 == 0:
                    ln = 17
                elif v % 10 == 0:
                    ln = 11
                else:
                    ln = 6
                cv2.line(canvas, (band_l - ln, Y), (band_l - 1, Y), (40, 40, 40), 1)
                if v % 20 == 0 or (v == int(bh) and (bh % 20) >= 14):
                    put(str(v), band_l - 26, Y + 4)
            for v in range(0, int(bh) + 1, 10):
                Y = int(round(oy + v * dsf))
                _alpha_line(canvas, (int(ox), Y), (int(ox + bw_d), Y), alpha=0.5 if v % 50 == 0 else 0.22)
        out = cv2.resize(canvas, None, fx=2.0, fy=2.0, interpolation=cv2.INTER_CUBIC)
        ok, enc = cv2.imencode(".png", out)
        return enc.tobytes() if ok else png_bytes
    except Exception as e:
        log("[人工] 标注图生成失败 (用原图): %s" % e)
        return png_bytes


def manual_push(ann_bytes, ctype, idx, total):
    """推一张验证码图 + 说明到 QQ。返回 challengeId 或 None。"""
    b64 = base64.b64encode(ann_bytes).decode("ascii")
    if ctype == "click":
        hint = ("【点选题 %d/%d】请按题目要求「依次点击」图上的文字/图标。\n"
                "看图读数: 顶部横轴是 x (0~330), 左侧纵轴是 y (0~235); 每 5 一小格, 每 10 一条线, 每 20 标数字。\n"
                "回复依次点击的坐标, 用分号隔开:  x1,y1;x2,y2;x3,y3\n"
                "示例: 132,88;250,140;80,200" % (idx, total))
    else:
        hint = ("【滑块题 %d/%d】找出形状能对上的缺口。\n"
                "回「正确缺口中心的 x 坐标」一个数字即可 (横轴 0~330, 每 5 一小格, 每 10 一条线, 每 20 标数字; "
                "竖线直接对着缺口中心读, 差 1~2 不影响)。" % (idx, total))
    body = {"imageBase64": b64, "task": "1ms", "hint": hint}
    try:
        req = urllib.request.Request(manual_base() + "/webhook/captcha",
                                     data=json.dumps(body).encode("utf-8"),
                                     headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=40) as r:
            resp = json.loads(r.read().decode())
    except Exception as e:
        log("[人工] 推图到 QQ 失败: %s" % e)
        return None
    if not resp.get("ok"):
        log("[人工] 推图到 QQ 失败: %s" % resp)
        return None
    return resp.get("challengeId")


def manual_poll(cid, wait_sec):
    """轮询等管理员 QQ 私聊回复。返回 answer str 或 None(超时)。"""
    deadline = time.time() + wait_sec
    t0 = time.time()
    last_log = 0
    while time.time() < deadline:
        time.sleep(3)
        try:
            url = manual_base() + "/webhook/captcha/result?id=" + urllib.parse.quote(str(cid))
            with urllib.request.urlopen(url, timeout=10) as r:
                st = json.loads(r.read().decode())
        except Exception:
            continue
        if st.get("status") == "answered" and st.get("answer"):
            return str(st["answer"])
        waited = int(time.time() - t0)
        if waited - last_log >= 60:
            last_log = waited
            log("[人工] 等待 QQ 回复... 已等 %ds / %ds" % (waited, wait_sec))
    return None


def manual_apply(page, ctype, ans, geom):
    """按 QQ 回复的答案在页面上执行拖动 / 点击 (坐标为相对 bg 左上角的 css px)。"""
    bx, by, bw, bh = geom["bg"]
    if ctype == "slider":
        nums = re.findall(r"-?\d+", ans)
        if not nums:
            log("[人工] 滑块答案解析失败: %r" % ans)
            return False
        u = float(nums[0])
        if u < 0 or u > bw + 20:
            log("[人工] 滑块答案 x=%s 超出范围 0~%s, 忽略" % (u, int(bw)))
            return False
        piece = geom.get("piece")
        if piece:
            pcx = piece[0] + piece[2] / 2.0 - bx
        else:
            pcx = 54.0  # 兜底: 常见初始位置
        dx = u - pcx
        hd = geom.get("handle")
        if hd:
            hcx = hd[0] + hd[2] / 2.0
            hcy = hd[1] + hd[3] / 2.0
        else:
            hcx, hcy = bx + pcx, by + bh + 34
        max_dx = (bx + bw) - pcx
        dx = max(0.0, min(dx, max_dx))
        log("[人工] 滑块: 拼图块中心=%.1f 回复x=%.0f -> dx=%.1f css (handle %.1f,%.1f)"
            % (pcx, u, dx, hcx, hcy))
        human_drag(page, hcx, hcy, hcx + dx, hcy, ms=random.randint(1000, 1400))
        return True
    if ctype == "click":
        pairs = re.findall(r"(\d+)\s*[,，、\s]\s*(\d+)", ans)
        if not pairs:
            nums = re.findall(r"\d+", ans)
            if len(nums) >= 2 and len(nums) % 2 == 0:
                pairs = [(nums[i], nums[i + 1]) for i in range(0, len(nums), 2)]
        if not pairs:
            log("[人工] 点选答案解析失败: %r" % ans)
            return False
        pts = []
        for (u, v) in pairs[:5]:
            uu = float(u)
            vv = float(v)
            if uu > bw + 20 or vv > bh + 20:
                continue
            pts.append((round(bx + uu, 1), round(by + vv, 1)))
        if not pts:
            log("[人工] 点选坐标全部越界: %r" % ans)
            return False
        log("[人工] 点选: %s -> 页面坐标 %s" % (ans, pts))
        for (px, py) in pts:
            page.mouse.move(px, py)
            time.sleep(random.uniform(0.08, 0.2))
            page.mouse.click(px, py)
            page.wait_for_timeout(random.randint(350, 650))
        cf = geom.get("confirm")
        if cf:
            page.wait_for_timeout(500)
            cx = cf[0] + cf[2] / 2.0
            cy = cf[1] + cf[3] / 2.0
            page.mouse.click(cx, cy)
            log("[人工] 已点「确定」 (%.0f,%.0f)" % (cx, cy))
        return True
    log("[人工] 未知题型: %s" % ctype)
    return False


def solve_manual(ctx, page, selftest=False):
    """人工兜底: 验证码图推 QQ → 等私聊回复 → 执行 → 校验。
    selftest=True 时以 window.__CAPRES.ticket 为成功标志(不真签)。
    返回 (ok, info)"""
    info = {}
    rounds = manual_rounds() if not selftest else 12
    wait_sec = manual_wait_sec()
    for rnd in range(1, rounds + 1):
        info["round"] = rnd
        # 1) 确认弹窗在(不在就点「立即签到」/ 刷新重开)
        t = captcha_type(ctx, page)
        if selftest and t == "click" and not os.environ.get("MS_TEST_CLICK"):
            # selftest 没法自动给点选坐标: 重开换滑块题
            log("[人工-selftest] 抽到点选题, 重开换题")
            try:
                page.reload(wait_until="domcontentloaded", timeout=40000)
                page.wait_for_timeout(3000)
                page.evaluate(JS_PREPARE_CAPTCHA)
                page.wait_for_timeout(1800)
            except Exception as e:
                log("[人工-selftest] 重开异常: %s" % str(e)[:120])
            continue
        if t not in ("slider", "click"):
            try:
                btn = page.get_by_text("立即签到", exact=False)
                if btn.count():
                    btn.first.click(timeout=6000)
                    page.wait_for_timeout(2200)
            except Exception:
                pass
            t = captcha_type(ctx, page)
        if t not in ("slider", "click"):
            try:
                log("[人工] 第%d轮 未找到弹窗(type=%s), 刷新页面重开" % (rnd, t))
                page.reload(wait_until="domcontentloaded", timeout=40000)
                page.wait_for_timeout(3000)
                btn = page.get_by_text("立即签到", exact=False)
                if btn.count():
                    btn.first.click(timeout=8000)
                page.wait_for_timeout(2400)
            except Exception as e:
                log("[人工] 重开验证码异常: %s" % str(e)[:120])
            t = captcha_type(ctx, page)
        if t not in ("slider", "click"):
            log("[人工] 第%d轮 仍无验证码弹窗(type=%s), 跳过" % (rnd, t))
            continue
        geom = captcha_geom(ctx, page)
        if geom.get("type") not in ("slider", "click") or not geom.get("bg") or not geom.get("wrap"):
            log("[人工] 第%d轮 读不到验证码几何: %s" % (rnd, json.dumps(geom, ensure_ascii=False)[:200]))
            page.wait_for_timeout(1000)
            continue
        t = geom["type"]
        # 2) 截图 + 标注刻度
        png = page.screenshot(type="png")
        if selftest and t == "slider":
            try:
                res0, _dbg0 = solve_png(png, geom)
                if res0:
                    pc = geom.get("piece")
                    if pc:
                        pcx = pc[0] + pc[2] / 2.0 - geom["bg"][0]
                        log("[selftest] 参考答案 x=%.0f (CV dx=%.1f)" % (pcx + res0["dx_css"], res0["dx_css"]))
            except Exception as e:
                log("[selftest] CV 参考异常: %s" % e)
        ann = annotate_captcha(png, geom, t)
        try:
            with open("/ql/data/1ms_manual_last.png", "wb") as _f:
                _f.write(png)
            with open("/ql/data/1ms_manual_last_ann.png", "wb") as _f:
                _f.write(ann)
        except Exception:
            pass
        # 3) 推 QQ 等回复
        cid = manual_push(ann, t, rnd, rounds)
        if not cid:
            continue
        info["challenge"] = cid
        log("[人工] 第%d轮 题型=%s 已推 QQ (challenge=%s), 等管理员回复..." % (rnd, t, cid))
        ans = manual_poll(cid, wait_sec)
        if ans is None:
            log("[人工] 等 QQ 回复超时 (%ds), 放弃本轮" % wait_sec)
            break
        log("[人工] 收到 QQ 回复: %s" % ans)
        if not manual_apply(page, t, ans, geom):
            continue
        page.wait_for_timeout(3000)
        if selftest:
            capres = page.evaluate("() => window.__CAPRES || null")
            if capres and capres.get("ticket"):
                info["type"] = t
                info["answer"] = ans
                return True, info
            log("[人工] 未通过, 回调=%s" % json.dumps(capres or {}, ensure_ascii=False)[:160])
        else:
            st = page.evaluate(JS_STATUS)
            d = (st.get("json") or {}).get("data") or {}
            if d.get("today_checked"):
                info["type"] = t
                info["answer"] = ans
                return True, info
            log("[人工] 未通过, 继续 (status=%s)" % json.dumps(st.get("json"), ensure_ascii=False)[:160])
        page.wait_for_timeout(1400)
    return False, info


# ----------------------------------------------------------------------------
# 浏览器侧
# ----------------------------------------------------------------------------
JS_STATUS = """async () => {
  const m = document.cookie.match(/auth_token=([^;]+)/);
  const t = m ? decodeURIComponent(m[1]) : '';
  try {
    const r = await fetch('/api/v1/mall/checkin/status', {headers: {'Authorization': 'Bearer ' + t}});
    let j = null; try { j = await r.json(); } catch (e) {}
    return {code: r.status, json: j};
  } catch (e) { return {code: -1, err: String(e)}; }
}"""

JS_PREPARE_CAPTCHA = """async () => {
  // 自建验证码实例 (selftest 用): 拿 params 并手动 show
  const m = document.cookie.match(/auth_token=([^;]+)/);
  const t = m ? decodeURIComponent(m[1]) : '';
  const resp = await fetch('/api/v1/mall/checkin/captcha/params', {method:'POST', headers:{'Content-Type':'application/json','Authorization':'Bearer '+t}, body: JSON.stringify({provider:'tencent'})});
  const j = await resp.json();
  window.__P = j.data;
  if (!window.TencentCaptcha) {
    await new Promise((res, rej) => { const s=document.createElement('script'); s.src='https://turing.captcha.qcloud.com/TJCaptcha.js'; s.onload=res; s.onerror=rej; document.head.appendChild(s); });
  }
  window.__CAPRES = null;
  window.__AC = new window.TencentCaptcha(String(window.__P.params.captchaAppId), (res) => { window.__CAPRES = res; }, {userLanguage:'zh-cn', aidEncrypted: window.__P.params.aidEncrypted});
  window.__AC.show();
  return {uuid: window.__P.sessionUuid, appid: window.__P.params.captchaAppId};
}"""


def ensure_xvfb():
    if os.environ.get("DISPLAY"):
        return
    try:
        # 注意: 不能用 pgrep -f 'Xvfb :99', 会匹配到 sh -c 自身命令行; 用 -x 按进程名精确匹配
        chk = subprocess.run(["sh", "-c", "pgrep -x Xvfb >/dev/null 2>&1 && echo yes || echo no"],
                             capture_output=True, text=True, timeout=10)
        if "yes" not in (chk.stdout or ""):
            # 清掉可能残留的锁/socket (容器重启后常见), 再起 Xvfb
            subprocess.run(["sh", "-c",
                            "rm -f /tmp/.X99-lock /tmp/.X11-unix/X99; "
                            "(Xvfb :99 -screen 0 1280x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &) ; sleep 1"],
                           timeout=15)
        for _ in range(20):
            if os.path.exists("/tmp/.X11-unix/X99"):
                break
            time.sleep(0.3)
    except Exception as e:
        log("ensure_xvfb 异常 (忽略): %s" % e)
    os.environ["DISPLAY"] = DISPLAY
    time.sleep(0.5)


def captcha_type(ctx, page):
    """读 closed shadow DOM (CDP pierce) 判断当前题型"""
    try:
        cdp = ctx.new_cdp_session(page)
        doc = cdp.send("DOM.getDocument", {"depth": -1, "pierce": True})
        try:
            cdp.detach()
        except Exception:
            pass
        s = json.dumps(doc, ensure_ascii=False)
    except Exception as e:
        return "err:" + str(e)[:60]
    if "click-type-wrap" in s:
        return "click"
    if "slider-type-wrap" in s:
        return "slider"
    return "none"


def human_drag(page, x1, y1, x2, y2, ms=1100):
    page.mouse.move(x1, y1)
    time.sleep(random.uniform(0.05, 0.15))
    page.mouse.down()
    time.sleep(random.uniform(0.05, 0.12))
    dist = x2 - x1
    t0 = time.time()
    while True:
        el = (time.time() - t0) * 1000.0
        p = min(1.0, el / ms)
        e = 1 - (1 - p) ** 3
        if p >= 1.0:
            break
        x = x1 + dist * e + random.uniform(-0.8, 0.8)
        y = y1 + random.uniform(-1.0, 1.0)
        page.mouse.move(x, y)
        time.sleep(random.uniform(0.008, 0.02))
    page.mouse.move(x2 + random.uniform(-0.5, 0.5), y2, steps=2)
    time.sleep(random.uniform(0.08, 0.25))
    page.mouse.up()


def solve_current_captcha(ctx, page, max_tries=8, tag="ck"):
    """当前已弹出的验证码 -> 解到成功 (页面状态会变成 today_checked)。
    返回 (ok, info)"""
    info = {}
    for attempt in range(max_tries):
        page.wait_for_timeout(1600)
        t = captcha_type(ctx, page)
        info["type_%d" % attempt] = t
        log("[验证码] 第%d次 题型=%s" % (attempt + 1, t))
        if t == "click":
            # 抽到点击图标题型: 刷新重开
            log("[验证码] 抽到点击图标题, 刷新重开一次")
            try:
                page.reload(wait_until="domcontentloaded", timeout=40000)
                page.wait_for_timeout(3200)
                btn = page.get_by_text("立即签到", exact=False)
                btn.first.click(timeout=8000)
            except Exception as e:
                log("[验证码] 刷新重开异常: %s" % str(e)[:120])
            continue
        if t == "none":
            # 弹窗没了: 重点一次
            try:
                btn = page.get_by_text("立即签到", exact=False)
                if btn.count():
                    btn.first.click(timeout=6000)
            except Exception:
                pass
            continue
        if t != "slider":
            page.wait_for_timeout(1000)
            continue
        png = page.screenshot(type="png")
        geom = captcha_geom(ctx, page)
        assets = captcha_assets(ctx, page)
        res, dbg = solve_png(png, geom, assets)
        save_dbg(png, geom, assets, res, dbg, "ck")
        if not res:
            log("[求解] 失败: %s" % json.dumps(dbg, ensure_ascii=False)[:300])
            page.wait_for_timeout(1200)
            continue
        log("[求解] %s | %s" % (json.dumps(res, ensure_ascii=False), json.dumps(dbg, ensure_ascii=False)[:300]))
        human_drag(page, res["handle_cx"], res["handle_cy"], res["target_x"], res["handle_cy"],
                   ms=random.randint(900, 1300))
        # 回调可能慢 (run11 实测 2.6s 还没回, 多等一会轮询, 最多 6s)
        j = {}
        d = {}
        for _ in range(12):
            page.wait_for_timeout(500)
            st = page.evaluate(JS_STATUS)
            j = st.get("json") or {}
            d = j.get("data") or {}
            if d.get("today_checked"):
                break
        if d.get("today_checked"):
            info["attempt"] = attempt + 1
            info["last"] = res
            return True, info
        log("[验证码] 未通过, 继续 (status=%s)" % json.dumps(j, ensure_ascii=False)[:160])
        # 失败后重开验证码, 换一道新题 (否则会重复同一题)
        try:
            page.reload(wait_until="domcontentloaded", timeout=40000)
            page.wait_for_timeout(3000)
            btn = page.get_by_text("立即签到", exact=False)
            if btn.count():
                btn.first.click(timeout=8000)
        except Exception:
            pass
    return False, info


def main():
    load_env_file()
    selftest = "--selftest" in sys.argv
    selftest_manual = selftest and ("--manual" in sys.argv)
    auto_tries = int(os.environ.get("MS_AUTO_TRIES", "4") or 4)
    if "--token" in sys.argv:
        tok = sys.argv[sys.argv.index("--token") + 1].strip()
        save_token(tok)
        return
    log("=== 1ms 签到 v2 开始%s ===" % (" (selftest-manual)" if selftest_manual else (" (selftest)" if selftest else "")))
    ensure_xvfb()
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            PROF_DIR, headless=False, executable_path=CHROME,
            args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-blink-features=AutomationControlled",
                  "--no-first-run", "--no-default-browser-check", "--lang=zh-CN", "--window-size=1280,900"],
            locale="zh-CN", timezone_id="Asia/Shanghai", user_agent=UA,
            viewport={"width": 1280, "height": 900}, device_scale_factor=1.5,
        )
        try:
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            token = get_static_token()
            if token:
                ctx.add_cookies([{"name": "auth_token", "value": token, "domain": "1ms.run", "path": "/"}])
            page.goto(CHECKIN_URL, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(3000)

            st = page.evaluate(JS_STATUS)
            code = st.get("code")
            j = st.get("json") or {}
            if code != 200 or (j.get("code") not in (0, None)):
                log("❌ 登录态异常: HTTP %s %s" % (code, json.dumps(j, ensure_ascii=False)[:200]))
                push("毫秒镜像签到", "❌ 登录态失效 (auth_token 过期?), 请重新登录刷新 token\nHTTP %s %s" % (code, str(j)[:120]), level="error")
                return
            d = j.get("data") or {}
            today = d.get("today")
            log("状态: today=%s checked=%s 连续=%s 累计=%s" % (today, d.get("today_checked"), d.get("continuous_days"), d.get("total_days")))

            if selftest:
                # 只测验证码: 自建实例 -> 求解 -> 看回调是否拿到 ticket
                r = page.evaluate(JS_PREPARE_CAPTCHA)
                log("[selftest] 拉起验证码: %s" % json.dumps(r, ensure_ascii=False)[:160])
                if selftest_manual:
                    page.wait_for_timeout(1800)
                    okm, infom = solve_manual(ctx, page, selftest=True)
                    log("[selftest] 人工过码结果: ok=%s %s" % (okm, json.dumps(infom, ensure_ascii=False)[:200]))
                    log("[selftest] %s" % ("✅ 人工过码 OK (拿到 ticket)" if okm else "❌ 人工过码未拿到 ticket"))
                    return
                for attempt in range(10):
                    page.wait_for_timeout(1600)
                    t = captcha_type(ctx, page)
                    log("[selftest] 第%d次 题型=%s" % (attempt + 1, t))
                    if t == "click":
                        # 关掉, 重新 show
                        try:
                            page.evaluate("() => { try { window.__AC.destroy && window.__AC.destroy(); } catch(e){} }")
                        except Exception:
                            pass
                        page.reload(wait_until="domcontentloaded", timeout=40000)
                        page.wait_for_timeout(3000)
                        page.evaluate(JS_PREPARE_CAPTCHA)
                        continue
                    if t != "slider":
                        continue
                    png = page.screenshot(type="png")
                    geom = captcha_geom(ctx, page)
                    assets = captcha_assets(ctx, page)
                    res, dbg = solve_png(png, geom, assets)
                    save_dbg(png, geom, assets, res, dbg, "st")
                    if not res:
                        log("[selftest] 求解失败: %s" % json.dumps(dbg, ensure_ascii=False)[:200])
                        page.reload(wait_until="domcontentloaded", timeout=40000); page.wait_for_timeout(3000)
                        page.evaluate(JS_PREPARE_CAPTCHA)
                        continue
                    log("[selftest] %s | %s" % (json.dumps(res, ensure_ascii=False), json.dumps(dbg, ensure_ascii=False)[:300]))
                    human_drag(page, res["handle_cx"], res["handle_cy"], res["target_x"], res["handle_cy"], ms=random.randint(900, 1300))
                    capres = None
                    for _ in range(12):
                        page.wait_for_timeout(500)
                        capres = page.evaluate("() => window.__CAPRES || null")
                        if capres and capres.get("ticket"):
                            break
                    log("[selftest] 验证码回调: %s" % json.dumps(capres, ensure_ascii=False)[:300])
                    if capres and capres.get("ticket"):
                        log("[selftest] ✅ 拿到 ticket, 求解器 OK")
                        return
                    # 失败重开
                    page.wait_for_timeout(800)
                log("[selftest] ❌ 未拿到 ticket")
                return

            if d.get("today_checked"):
                msg = "✅ %s 今日已签到\n连续 %s 天 / 累计 %s 天" % (today, d.get("continuous_days"), d.get("total_days"))
                log(msg.replace("\n", " | "))
                push("毫秒镜像签到", msg, level="ok")
                return

            # 点立即签到
            page.wait_for_timeout(random.randint(600, 1500))
            btn = page.get_by_text("立即签到", exact=False)
            if not btn.count():
                log("❌ 未找到「立即签到」按钮 (页面状态未知)")
                push("毫秒镜像签到", "⚠️ 未找到「立即签到」按钮, 请人工确认 1ms 页面", level="warn")
                return
            btn.first.click(timeout=8000)
            ok, info = solve_current_captcha(ctx, page, max_tries=auto_tries)
            info_s = json.dumps(info, ensure_ascii=False)[:200]
            if not ok and manual_enabled():
                log("[签到] 自动过码 %d 次未成功 (%s), 转入人工兜底 (QQ)" % (auto_tries, info_s))
                ok, minfo = solve_manual(ctx, page)
                info["manual"] = minfo
                if not ok:
                    log("[签到] 人工过码未成功: %s" % json.dumps(minfo, ensure_ascii=False)[:200])
            st2 = page.evaluate(JS_STATUS)
            d2 = (st2.get("json") or {}).get("data") or {}
            # token 若被刷新则写回
            try:
                cks = ctx.cookies("https://1ms.run")
                for c in cks:
                    if c["name"] == "auth_token" and c["value"]:
                        if c["value"] != token:
                            save_token(c["value"])
                        break
            except Exception:
                pass
            if ok or d2.get("today_checked"):
                msg = "🎉 %s 签到成功\n连续 %s 天 / 累计 %s 天" % (
                    d2.get("today") or today, d2.get("continuous_days"), d2.get("total_days"))
                log(msg.replace("\n", " | "))
                push("毫秒镜像签到", msg, level="ok")
            else:
                man = info.get("manual") or {}
                tail = ""
                if man:
                    tail = " + 人工过码 %d 轮" % int(man.get("round") or 0)
                log("⚠️ 签到未成功 (自动 %d 次%s 未过)" % (auto_tries, tail))
                push("毫秒镜像签到", "⚠️ %s 签到失败: 自动过码 %d 次%s 均未通过, 请手动签到"
                     % (today, auto_tries, tail), level="warn")
        finally:
            try:
                ctx.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
    sys.stdout.flush()
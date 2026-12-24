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
import sys
import json
import time
import random
import datetime
import subprocess
import urllib.request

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


def solve_from_bg(bg):
    """返回 (dx_dev, dbg) —— 正确缺口相对拼图块的水平位移 (device px)"""
    piece = find_piece(bg)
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
    if st[best][4] < 25:
        return None
    ccx, ccy = ce[best]
    return (float(x + ccx), float(y0 + ccy))


def solve_png(png_bytes):
    """整页 png bytes -> dict(dx_css, handle_cx, handle_cy, target_x) 或 (None, dbg)"""
    arr = np.frombuffer(png_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        return None, {"err": "bad png"}
    H, W = img.shape[:2]
    bg_rect = locate_bg(img)
    if not bg_rect:
        return None, {"err": "bg not found"}
    x, y, w, h = bg_rect
    bg = img[y:y + h, x:x + w]
    dx_dev, dbg = solve_from_bg(bg)
    if dx_dev is None:
        return None, dbg
    hc = find_handle(img, bg_rect)
    if not hc:
        return None, {"err": "no handle", "bg": bg_rect}
    dsf = H / 900.0
    return {
        "dx_css": round(dx_dev / dsf, 1),
        "handle_cx": round(hc[0] / dsf, 1),
        "handle_cy": round(hc[1] / dsf, 1),
        "target_x": round(hc[0] / dsf + dx_dev / dsf, 1),
        "bg_rect": [int(v) for v in bg_rect],
    }, dbg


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
        res, dbg = solve_png(png)
        if not res:
            log("[求解] 失败: %s" % json.dumps(dbg, ensure_ascii=False)[:300])
            page.wait_for_timeout(1200)
            continue
        log("[求解] %s" % json.dumps(res, ensure_ascii=False))
        human_drag(page, res["handle_cx"], res["handle_cy"], res["target_x"], res["handle_cy"],
                   ms=random.randint(900, 1300))
        page.wait_for_timeout(2600)
        st = page.evaluate(JS_STATUS)
        j = st.get("json") or {}
        d = j.get("data") or {}
        if d.get("today_checked"):
            info["attempt"] = attempt + 1
            info["last"] = res
            return True, info
        log("[验证码] 未通过, 继续 (status=%s)" % json.dumps(j, ensure_ascii=False)[:160])
    return False, info


def main():
    load_env_file()
    selftest = "--selftest" in sys.argv
    if "--token" in sys.argv:
        tok = sys.argv[sys.argv.index("--token") + 1].strip()
        save_token(tok)
        return
    log("=== 1ms 签到 v2 开始%s ===" % (" (selftest)" if selftest else ""))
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
                    res, dbg = solve_png(png)
                    if not res:
                        log("[selftest] 求解失败: %s" % json.dumps(dbg, ensure_ascii=False)[:200])
                        page.reload(wait_until="domcontentloaded", timeout=40000); page.wait_for_timeout(3000)
                        page.evaluate(JS_PREPARE_CAPTCHA)
                        continue
                    log("[selftest] %s" % json.dumps(res, ensure_ascii=False))
                    human_drag(page, res["handle_cx"], res["handle_cy"], res["target_x"], res["handle_cy"], ms=random.randint(900, 1300))
                    page.wait_for_timeout(2600)
                    capres = page.evaluate("() => window.__CAPRES || null")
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
            ok, info = solve_current_captcha(ctx, page)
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
                log("⚠️ 签到未成功 (验证码 %d 次未过)" % 8)
                push("毫秒镜像签到", "⚠️ %s 签到失败: 验证码未通过 (已试 8 次), 请手动签到" % today, level="warn")
        finally:
            try:
                ctx.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
    sys.stdout.flush()
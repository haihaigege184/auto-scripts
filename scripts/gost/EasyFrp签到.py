#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
EasyFrp (easyfrp.sian.one) 每日签到 —— GOSTC 改版后的新平台

迁移背景 (2026-10-10):
  GOSTC 改版, 签到迁到 EasyFrp 新平台, 老域名 gost.sian.one 即将弃用。
  新旧平台接口结构几乎同构, 唯一差异 = 登录与签到都需图形验证码(4位数字)。

接口 (从官方前端 bundle 反查得到):
  POST /api/v1/auth/login              {account, password, captchaKey, captchaValue}
  POST /api/v1/auth/captcha                        -> {key, bs64}
  POST /api/v1/auth/userinfo                      -> 用户信息/积分
  POST /api/v1/auth/sign              {captchaKey, captchaValue} -> {score}
  POST /api/v1/normal/system/user/sign/summary    -> 签到日历/积分汇总
  鉴权头: Token: <jwt>   (注意不是 Authorization: Bearer)

验证码处理 (推荐走 ddddocr 容器服务, 仓库 haihaigege184/easyfrp-ocr):
  ★ 关键实测结论 (2026-10, 用登录接口当裁判自动测出, 非人工标注):
      ddddocr 的输出可二分 ——
        输出「4 位纯数字」→ 准确率 100% (raw 24/24)
        输出其他(含字母/位数不对) → 准确率 0%
      因此策略是「只在服务标记 clean 时才提交, 不确定就换图」。
      宿主机服务跑双通道 (raw 原图 + bright 亮度分离去彩线):
        单张图 clean 概率 93.3%, clean 时命中率 100%, 平均 1.07 张图即可登录成功。
  captchaKey 一次性但可重复提交, 因此重试成本极低。
  (旧结论"ddddocr 仅 29%"是错的 —— 那是拿 72 张人工标注样本测的,
   而该批标注本身约 30% 有误, 把正确识别也判成了错。)

环境变量:
  EF_ACCOUNT   —— 账号 (必填, 默认回落到 GOST_ACCOUNT)
  EF_PASSWORD  —— 密码 (必填, 默认回落到 GOST_PASSWORD)
  EF_BASE      —— 域名, 默认 https://easyfrp.sian.one
  EF_TOKEN_FILE—— JWT 缓存路径, 默认 /ql/data/ef_token.txt (登录一次可用 7 天)
  EF_MAX_TRY   —— 验证码最大重试轮数, 默认 25
  EF_CAPTCHA_MODE —— 验证码来源: auto(默认, 先OCR后转人工) | manual(直接人工) | ocr(只用OCR)
  EF_OCR_URL   —— OCR 服务地址(容器), 如 http://172.17.0.1:13003/ocr
                  不设则只用本地 cv2 模块(准确率低, 强烈建议配这个)
  EF_OCR_TRY   —— auto 模式下先试 OCR 的轮数, 默认 2 (建议设 12)
  EF_HUMAN_TRY —— 人工过码最多尝试轮数, 默认 3
  EF_UNSURE_MAX—— 连续多少轮"不确定"后强制提交最佳候选, 默认 8 (防服务异常时空转)
  EF_CAPTCHA_WAIT  —— 人工过码最长等待秒数, 默认 300
  EF_CAPTCHA_WEBHOOK —— 人工过码网关, 默认 http://172.17.0.1:13004
                  (SEA2 插件 plugins/easyfrp; 13002 是 ql-notify, 只做通知不过码)
  EF_ADMIN    —— 收验证码的 QQ 号 (默认用 SEA2 的 superAdmin)
  EF_CAPTCHA_VALUE —— 直接指定验证码值 (调试用, 优先级最高)

定时 (青龙容器内): 25 8 * * *
"""

import base64
import datetime
import json
import os
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import ef_captcha_ocr as ocr
    OCR_IMPORT_ERR = ""
except Exception as _e:   # cv2 缺失时不阻塞登录/签到主体逻辑
    ocr = None
    # 记录原因: 静默 except 会让"OCR 其实坏了"变成看不见的降级
    OCR_IMPORT_ERR = f"{type(_e).__name__}: {_e}"

DEFAULT_BASE = "https://easyfrp.sian.one"
API_PREFIX = "/api"          # 前端 axios baseURL 就是 /api, 漏掉会拿到 SPA 的 index.html
LOGIN_API = "/v1/auth/login"
CAPTCHA_API = "/v1/auth/captcha"
USERINFO_API = "/v1/auth/userinfo"
SIGN_API = "/v1/auth/sign"
SUMMARY_API = "/v1/normal/system/user/sign/summary"

USER_AGENTS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
]

ENV_FILE_CANDIDATES = [
    "/ql/data/config/env.sh",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "env.sh"),
]

# OCR 分数低于此值时, 连"最可能"的猜测都不可信, 直接换图 (不浪费提交)。
# 刻意定得比 ocr 模块的 MIN_CHAR_SCORE 低 —— 因为服务端是最终裁判,
# 猜错只是浪费一轮(captchaKey 可重复提交), 而漏掉可猜的图会白白损失成功率。
# 实测 OCR 裸准确率约 55%, 靠换图重试可把成功率推到接近 100%。
MIN_SUBMIT_SCORE = float(os.environ.get("EF_MIN_SUBMIT_SCORE", "0.45") or 0.45)


# ============================ 基础设施 ============================
def load_env_file():
    """解析 env.sh 的 `export KEY=VALUE` 注入 os.environ (青龙 task 不自动注入 Envs 表)。"""
    for path in ENV_FILE_CANDIDATES:
        if not os.path.exists(path):
            continue
        try:
            with open(path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line.startswith("export ") or "=" not in line:
                        continue
                    k, v = line[7:].split("=", 1)
                    k, v = k.strip(), v.strip().strip('"').strip("'")
                    if k and k not in os.environ:
                        os.environ[k] = v
        except Exception as e:
            print(f"[env] 读取 {path} 失败 (已忽略): {e}", flush=True)


def log_path():
    lp = os.environ.get("EF_LOG_FILE", "").strip()
    if lp:
        return lp
    if os.path.isdir("/ql/data"):
        return "/ql/data/ef_checkin.log"
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "ef_checkin.log")


def log(msg):
    line = f"[{datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
    print(line, flush=True)
    try:
        with open(log_path(), "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def base_url():
    return (os.environ.get("EF_BASE", "").strip() or DEFAULT_BASE).rstrip("/")


def api_call(path, data=None, token=None, timeout=20):
    """返回 (code, obj, http_status)。code 为业务 code, None 表示网络/解析失败。"""
    url = base_url() + API_PREFIX + path
    headers = {
        "User-Agent": random.choice(USER_AGENTS),
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/json",
        "Referer": base_url() + "/",
        "Origin": base_url(),
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-origin",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "DNT": "1",
    }
    if token:
        headers["Token"] = token
    body = json.dumps(data).encode("utf-8") if data is not None else None
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "ignore")
            try:
                obj = json.loads(raw)
            except Exception:
                return None, raw, r.status
            return obj.get("code"), obj, r.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "ignore")
        try:
            obj = json.loads(raw)
            return obj.get("code"), obj, e.code
        except Exception:
            return None, raw, e.code
    except Exception as e:
        return None, f"{type(e).__name__}: {e}", 0


# ============================ token 缓存 ============================
def token_file():
    p = os.environ.get("EF_TOKEN_FILE", "").strip()
    if p:
        return p
    if os.path.isdir("/ql/data"):
        return "/ql/data/ef_token.txt"
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), ".ef_token")


def save_token(tok):
    try:
        p = token_file()
        d = os.path.dirname(p)
        if d:
            os.makedirs(d, exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            f.write(tok)
        os.chmod(p, 0o600)
    except Exception as e:
        log(f"[token] 写缓存失败(忽略): {e}")


def load_cached_token():
    p = token_file()
    if not os.path.exists(p):
        return None
    try:
        with open(p, "r", encoding="utf-8") as f:
            t = f.read().strip()
        return t or None
    except Exception:
        return None


def clear_token():
    try:
        p = token_file()
        if os.path.exists(p):
            os.remove(p)
    except Exception:
        pass


# ============================ 验证码 ============================
def fetch_captcha():
    """-> (key, bs64) ; 失败返回 (None, None)。"""
    code, obj, status = api_call(CAPTCHA_API, {})
    if code == 0 and isinstance(obj, dict):
        d = obj.get("data") or {}
        return d.get("key"), d.get("bs64")
    log(f"  [captcha] 获取失败 HTTP={status} resp={str(obj)[:120]}")
    return None, None


def ocr_captcha(bs64, verbose=True):
    """OCR 识别。优先走宿主机 ddddocr 服务(方案B), 失败再退回本地 cv2 模块。

    宿主机服务: ef_ocr_service.py (Debian, onnxruntime 有 wheel)
      青龙容器是 Alpine musl, onnxruntime 装不上, 所以重活放宿主机, 容器只发 HTTP。
      EF_OCR_URL=http://172.17.0.1:13003/ocr
    """
    # --- 1) 宿主机 ddddocr 服务 ---
    host_ocr = os.environ.get("EF_OCR_URL", "").strip()
    if host_ocr:
        try:
            body = json.dumps({"imageBase64": bs64}).encode("utf-8")
            req = urllib.request.Request(
                host_ocr, data=body,
                headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.urlopen(req, timeout=20) as r:
                resp = json.loads(r.read().decode())
            ch = resp.get("channels") or {}
            raw_t = (ch.get("raw") or {}).get("text")
            br_t = (ch.get("bright") or {}).get("text")
            if verbose:
                log(f"  [ocr] 宿主机双通道 raw={raw_t} bright={br_t} "
                    f"clean={resp.get('clean')} {resp.get('ms')}ms")
            if resp.get("ok") and resp.get("text"):
                # clean=True: 服务在「4位纯数字」通道上给出了答案(实测该条件下近乎必对)
                # clean=False: 两个通道都不确定 —— 换图比浪费一次提交更划算
                if resp.get("clean") is False:
                    return None, {"mode": "ocr_unsure", "text": resp["text"],
                                  "channels": ch}
                return resp["text"], {"mode": "host_ocr", "text": resp["text"],
                                      "conf": resp.get("conf", 1.0), "clean": True}
            if verbose:
                log(f"  [ocr] 宿主机服务返回异常: {resp}")
        except Exception as e:
            if verbose:
                log(f"  [ocr] 宿主机服务不可用({type(e).__name__}), 尝试本地模块")

    # --- 2) 本地 cv2 模块 ---
    if ocr is None:
        return None, {"mode": "no_ocr"}
    try:
        tpl = ocr.load_templates()
        r = ocr.ocr_bs64(bs64, templates=tpl)
        if verbose:
            log(f"  [captcha] 本地OCR={r['text'] or '----'} score={r['score']} "
                f"margin={r['min_margin']} ok={r['ok']} {r['debug']}")
        # score 过低说明连候选都不可靠, 换图; 仅仅 margin 小则照提交让服务端判
        if r["score"] < MIN_SUBMIT_SCORE:
            return None, r
        return r["text"], r
    except Exception as e:
        log(f"  [captcha] OCR 异常: {e}")
        return None, {"mode": "ocr_error", "err": str(e)}


def solve_captcha(bs64, task="easyfrp", verbose=True, mode=None):
    """取得验证码值。返回 (value, info)。

    mode 由调用方（login_with_captcha / do_sign）按轮次决定并传入：
      auto 模式下前 EF_OCR_TRY 轮传 "ocr"，之后传 "manual" —— 之前这里
      重新读全局 captcha_mode()（恒为 auto），导致 auto 模式的「人工兜底」
      实际仍在调 OCR（OCR 挂了就静默返回 no_ocr，还被计成人工过码失败）。
    不传 mode 时退回全局 EF_CAPTCHA_MODE。
    环境变量 EF_CAPTCHA_VALUE 可强制指定(调试用), 优先级最高。
    """
    manual = os.environ.get("EF_CAPTCHA_VALUE", "").strip()
    if manual:
        return manual, {"mode": "forced"}
    use = (mode or captcha_mode()).lower()
    if use == "manual":
        return _ask_human(bs64, task)
    return ocr_captcha(bs64, verbose=verbose)


def save_captcha_png(bs64, path):
    """把验证码存成图片, 供人工查看 (EF_MANUAL_CAPTCHA=1 时的兜底)。"""
    try:
        with open(path, "wb") as f:
            f.write(base64.b64decode(bs64))
        return path
    except Exception:
        return None


# -------- 人工过码: 通过 SEA2 插件把图片推 QQ, 人工回复数字后轮询取回 --------
def _webhook_base():
    # 过码通道已从 ql-notify(13002) 拆到独立插件 plugins/easyfrp(13004)
    return (os.environ.get("EF_CAPTCHA_WEBHOOK", "").strip()
            or "http://172.17.0.1:13004").rstrip("/")


def _ask_human(bs64, task):
    """把验证码推到 QQ, 阻塞轮询等待人工回复。返回 (value, err)。

    协议 (SEA2 easyfrp 插件 / 原 ql-notify 3.2.0 拆分而来):
      POST {base}/webhook/captcha  {imageBase64, task, admin?} -> {ok, challengeId}
      GET  {base}/webhook/captcha/result?id=<challengeId>    -> {status: pending|answered, answer}
    插件侧 challenge TTL 10 分钟, 这里默认等 300 秒, 超时即放弃本轮。
    """
    hook = _webhook_base()
    body = {"imageBase64": bs64, "task": task}
    admin = os.environ.get("EF_ADMIN", "").strip()
    if admin:
        body["admin"] = admin
    try:
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(
            hook + "/webhook/captcha", data=data,
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=30) as r:
            resp = json.loads(r.read().decode())
    except Exception as e:
        return None, {"mode": "push_fail", "err": f"{type(e).__name__}: {e}"}
    if not resp.get("ok"):
        return None, {"mode": "push_fail", "err": f"webhook 返回失败: {resp}"}

    cid = resp.get("challengeId")
    log(f"  [human] 验证码已推送到 QQ (challenge={cid}), 等待人工回复...")
    wait = int(os.environ.get("EF_CAPTCHA_WAIT", "300") or 300)
    deadline = time.time() + wait
    poll = 0
    while time.time() < deadline:
        time.sleep(3)
        poll += 1
        try:
            url = hook + "/webhook/captcha/result?id=" + urllib.parse.quote(str(cid or ""))
            with urllib.request.urlopen(url, timeout=10) as r:
                st = json.loads(r.read().decode())
        except Exception:
            continue
        if st.get("status") == "answered" and st.get("answer"):
            log(f"  [human] 收到人工回复: {st['answer']} (等待 {poll * 3}s)")
            return str(st["answer"]), {"mode": "human", "answer": str(st["answer"])}
        if poll % 20 == 0:
            log(f"  [human] 仍在等待人工回复... 已等 {poll * 3}s")
    return None, {"mode": "human_timeout", "err": f"等待人工回复超时({wait}s)"}


def captcha_mode():
    return (os.environ.get("EF_CAPTCHA_MODE", "").strip() or "auto").lower()


# ============================ 登录 ============================
def login_with_captcha(account, password, max_try=None):
    """反复取验证码 -> 求解 -> 登录。成功返回 (token, None)。

    auto 模式: 先用 OCR 试 OCR_TRY 轮(实测线上准确率极低), 仍失败则转人工过码;
                人工模式再试 HUMAN_TRY 轮。
    """
    max_try = int(os.environ.get("EF_MAX_TRY", "25") or 25)
    mode = captcha_mode()
    ocr_try = int(os.environ.get("EF_OCR_TRY", "2") or 2)
    human_try = int(os.environ.get("EF_HUMAN_TRY", "3") or 3)
    best_seen = None
    human_fail = 0
    unsure_streak = 0
    unsure_max = int(os.environ.get("EF_UNSURE_MAX", "8") or 8)

    for i in range(1, max_try + 1):
        # auto 模式: 前 ocr_try 轮走 OCR, 之后转人工
        use_mode = mode
        if mode == "auto":
            use_mode = "ocr" if i <= ocr_try else "manual"
        if use_mode == "manual" and human_fail >= human_try:
            return None, f"人工过码连续失败 {human_fail} 次, 放弃"
        # 仅当「本地 cv2 缺失」且「宿主机 OCR 服务也未配置」时才降级人工
        if (use_mode == "ocr" and ocr is None and mode == "auto"
                and not os.environ.get("EF_OCR_URL", "").strip()):
            use_mode = "manual"

        key, bs64 = fetch_captcha()
        if not key or not bs64:
            time.sleep(1.5)
            continue
        value, info = solve_captcha(bs64, task="easyfrp_login", verbose=(use_mode == "ocr"), mode=use_mode)
        info = info if isinstance(info, dict) else {}
        if info.get("mode") == "forced" or (info.get("text") and best_seen is None):
            best_seen = info.get("text") or best_seen
        if not value:
            if info.get("mode") == "ocr_unsure":
                unsure_streak += 1
                # 兜底: 万一服务持续"不确定", 不要空转到轮次耗尽
                if unsure_streak >= unsure_max and info.get("text"):
                    value = str(info["text"])
                    log(f"  [login] 连续 {unsure_streak} 轮不确定, 强制提交候选 {value}")
            if not value:
                if use_mode == "manual":
                    human_fail += 1
                    log(f"  [login] 人工过码未取得结果: {info.get('mode')}")
                time.sleep(random.uniform(0.6, 1.4))
                continue
        else:
            unsure_streak = 0
        code, obj, status = api_call(LOGIN_API, {
            "account": account, "password": password,
            "captchaKey": key, "captchaValue": value,
        })
        if code == 0 and isinstance(obj, dict):
            tok = (obj.get("data") or {}).get("token")
            if tok:
                log(f"  [login] 第 {i} 轮成功 (方式={use_mode}, 验证码={value})")
                return tok, None
        msg = obj.get("msg", "") if isinstance(obj, dict) else str(obj)
        log(f"  [login] 第 {i} 轮失败(方式={use_mode}): HTTP={status} msg={msg} (验证码={value})")
        if "密码" in str(msg) or "账号" in str(msg):
            return None, f"账号或密码错误: {msg}"
        if use_mode == "manual":
            human_fail += 1
        time.sleep(random.uniform(0.8, 1.8))
    return None, f"验证码重试 {max_try} 轮仍未登录成功 (最后识别={best_seen})"


def ensure_token(account, password):
    """优先用缓存 token(7天有效), 否则重新登录。返回 (token, err)。"""
    cached = load_cached_token()
    if cached:
        code, obj, _ = api_call(USERINFO_API, {}, token=cached)
        if code == 0:
            log("  [token] 命中缓存且有效")
            return cached, None
        log("  [token] 缓存失效, 重新登录")
        clear_token()
    tok, err = login_with_captcha(account, password)
    if tok:
        save_token(tok)
    return tok, err


# ============================ 签到 ============================
def get_sign_records(token, days=14):
    """查最近 N 天签到记录。返回 (全部记录 list, 今日记录 dict|None)。

    实测 SUMMARY_API 必须传 start/end(YYYY-MM-DD), 返回:
      {"code":0,"data":[{"dateOnly":"2026-10-19","score":"3","createdAt":"..."}]}
    这是判断"今天到底签没签"的唯一可靠依据 —— 不靠 signScore 变化去猜。
    """
    today = time.strftime("%Y-%m-%d")
    start = time.strftime("%Y-%m-%d", time.localtime(time.time() - days * 86400))
    code, obj, _ = api_call(SUMMARY_API, {"start": start, "end": today}, token=token)
    if code != 0 or not isinstance(obj, dict):
        return [], None
    data = obj.get("data")
    if not isinstance(data, list):
        return [], None
    recs = [r for r in data if isinstance(r, dict)]
    today_rec = next((r for r in recs if str(r.get("dateOnly")) == today), None)
    return recs, today_rec


def get_userinfo(token):
    code, obj, _ = api_call(USERINFO_API, {}, token=token)
    if code == 0 and isinstance(obj, dict):
        return obj.get("data") or {}
    return {}


def _sign_score(info):
    """从 userinfo 里取累计签到积分 (signScore)。"""
    try:
        return int(info.get("signScore", 0) or 0)
    except (TypeError, ValueError):
        return 0


def do_sign(token, account, password, score_before=None):
    """执行签到(带验证码重试)。返回 (status, detail)。

    status: SUCCESS / ALREADY / FAIL
    auto 模式同登录: 先 OCR 试 EF_OCR_TRY 轮, 之后转人工过码(最多 EF_HUMAN_TRY 轮)。

    判定依据只有服务端签到记录(get_sign_records 查 SUMMARY_API):
      - 进入前有今日记录 -> ALREADY, 直接收工
      - 提交后能查到今日记录 -> SUCCESS
      - 轮次用尽仍无记录 -> FAIL

    ⚠️ 历史教训(2026-10-16~18 连续漏签却每天报「已签到」):
      旧逻辑用「提交后 signScore 没涨」反推「今日已签」。但验证码识别失败、
      人工超时同样不会涨分 —— 于是把彻底失败伪装成了成功, 积分三天零增长
      却无人察觉。**任何「分数没涨」都不得推导为「已签到」**。
    已签到时服务端文案与「验证码错误」相同, 也不可作为判据。
    """
    max_try = int(os.environ.get("EF_MAX_TRY", "25") or 25)
    mode = captcha_mode()
    ocr_try = int(os.environ.get("EF_OCR_TRY", "2") or 2)
    human_try = int(os.environ.get("EF_HUMAN_TRY", "3") or 3)
    # 0) 先查服务端签到记录 —— 今天已有记录就直接收工, 不浪费任何验证码
    _, today_rec = get_sign_records(token)
    if today_rec:
        return "ALREADY", (f"今日已签到 (+{today_rec.get('score')} 积分, "
                           f"{today_rec.get('createdAt')})")

    best = None
    human_fail = 0
    unsure_streak = 0
    unsure_max = int(os.environ.get("EF_UNSURE_MAX", "8") or 8)
    for i in range(1, max_try + 1):
        use_mode = mode
        if mode == "auto":
            use_mode = "ocr" if i <= ocr_try else "manual"
        if use_mode == "manual" and human_fail >= human_try:
            break
        # 仅当「本地 cv2 缺失」且「宿主机 OCR 服务也未配置」时才降级人工
        if (use_mode == "ocr" and ocr is None and mode == "auto"
                and not os.environ.get("EF_OCR_URL", "").strip()):
            use_mode = "manual"

        key, bs64 = fetch_captcha()
        if not key or not bs64:
            time.sleep(1.5)
            continue
        value, info = solve_captcha(bs64, task="easyfrp_sign", verbose=(use_mode == "ocr"), mode=use_mode)
        info = info if isinstance(info, dict) else {}
        if info.get("text") and best is None:
            best = info["text"]
        if not value:
            if info.get("mode") == "ocr_unsure":
                unsure_streak += 1
                if unsure_streak >= unsure_max and info.get("text"):
                    value = str(info["text"])
                    log(f"  [sign] 连续 {unsure_streak} 轮不确定, 强制提交候选 {value}")
            if not value:
                if use_mode == "manual":
                    human_fail += 1
                time.sleep(random.uniform(0.6, 1.4))
                continue
        else:
            unsure_streak = 0
        code, obj, status = api_call(SIGN_API, {"captchaKey": key, "captchaValue": value}, token=token)
        if code == 0 and isinstance(obj, dict):
            d = obj.get("data") or {}
            score = d.get("score", d.get("Score", "?"))
            log(f"  [sign] 第 {i} 轮签到成功(方式={use_mode}), 获得 {score} 积分")
            # 服务端记录二次确认 —— 防止接口返回 code=0 但实际未入账
            _, rec = get_sign_records(token)
            if rec:
                log(f"  [sign] 服务端记录已确认: {rec.get('dateOnly')} +{rec.get('score')}")
            else:
                log("  [sign] ⚠️ 接口返回成功但签到记录未查到, 下轮会再核对")
            return "SUCCESS", f"签到成功, 获得 {score} 积分"
        msg = obj.get("msg", "") if isinstance(obj, dict) else str(obj)
        log(f"  [sign] 第 {i} 轮(方式={use_mode}): HTTP={status} msg={msg} (验证码={value})")
        if "已签" in str(msg):
            return "ALREADY", "今日已签到"
        if use_mode == "manual":
            human_fail += 1
        time.sleep(random.uniform(0.8, 1.8))

    # 全部轮次用尽: 再查一次服务端记录。只有确实存了今日记录才算成功 ——
    # 「分数没涨」绝不能推成「已签到」(那正是 10/16-10/18 连续漏签还被报成功的根因)。
    _, rec = get_sign_records(token)
    if rec:
        return "SUCCESS", f"签到成功 (+{rec.get('score')} 积分, 服务端记录确认)"
    if human_fail >= human_try and human_fail > 0:
        return "FAIL", f"人工过码连续失败 {human_fail} 次, 今日未签到"
    return "FAIL", f"验证码重试 {max_try} 轮未完成签到 (最后识别={best})"


# ============================ 推送 ============================
def push(title, content, level="ok"):
    """青龙 notify/sendNotify -> 自建 webhook -> 仅本地日志。"""
    pushed = False
    for mod in ("notify", "sendNotify"):
        try:
            m = __import__(mod)
            m.send(title, content)
            pushed = True
            log(f"[推送] {mod}.send ok")
        except Exception:
            pass
    wh = os.environ.get("MS_WEBHOOK_URL", "").strip()
    if wh:
        try:
            data = json.dumps({"title": title, "content": content, "level": level}).encode()
            req = urllib.request.Request(wh, data=data,
                                         headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.urlopen(req, timeout=10) as r:
                log(f"[推送] webhook HTTP {r.status}")
            pushed = True
        except Exception as e:
            log(f"[推送] webhook 失败(忽略): {e}")
    if not pushed:
        log("[推送] 无可用推送渠道, 仅本地日志")


# ============================ 主流程 ============================
def maybe_random_delay():
    """7 点档定时触发时随机延迟执行, 规避「每天同一秒签到」的机器特征。

    只在 localtime 小时 == 7 时生效 —— 其余时段视为手动触发, 立即执行,
    免得人工临时补签还要等一小时。
    cron 配 `0 7 * * *`, 实际开始时间落在 7:01~7:58 之间。
    """
    if os.environ.get("EF_RANDOM_DELAY", "1").strip() == "0":
        return
    if time.localtime().tm_hour != 7:
        return
    lo = int(os.environ.get("EF_RANDOM_DELAY_MIN", "60") or 60)
    hi = int(os.environ.get("EF_RANDOM_DELAY_MAX", "3480") or 3480)
    delay = random.randint(min(lo, hi), max(lo, hi))
    target = time.strftime("%H:%M:%S", time.localtime(time.time() + delay))
    log(f"⏱ 随机延迟 {delay}s 后开始 (预计 {target}), 规避固定时间特征")
    time.sleep(delay)


def main():
    load_env_file()
    log("=" * 46)
    log("EasyFrp 每日签到开始 (新平台)")
    account = (os.environ.get("EF_ACCOUNT", "").strip()
               or os.environ.get("GOST_ACCOUNT", "").strip())
    password = (os.environ.get("EF_PASSWORD", "").strip()
                or os.environ.get("GOST_PASSWORD", "").strip())
    if not account or not password:
        log("❌ 未配置 EF_ACCOUNT/EF_PASSWORD (或 GOST_ACCOUNT/GOST_PASSWORD)")
        push("❌ EasyFrp 签到失败", "未配置账号或密码", "error")
        return 1

    maybe_random_delay()

    _host_ocr = os.environ.get("EF_OCR_URL", "").strip()
    log(f"ℹ️ 验证码模式: {captcha_mode()}"
        + (" (OCR: 宿主机 ddddocr)" if (_host_ocr and captcha_mode() != "manual")
           else " (仅人工过码)" if captcha_mode() != "ocr" else " (仅本地cv2)"))
    if ocr is None:
        # 本地 cv2 缺失不等于要转人工 —— 宿主机 OCR 服务才是主力通道
        if _host_ocr:
            log(f"ℹ️ 本地 cv2 未安装(容器 Alpine 常态), 走宿主机 OCR: {_host_ocr}"
                + (f" [{OCR_IMPORT_ERR}]" if OCR_IMPORT_ERR else ""))
        else:
            log("⚠️ 本地 OCR 模块不可用且未配置 EF_OCR_URL, 将直接走人工过码通道"
                + (f" ({OCR_IMPORT_ERR})" if OCR_IMPORT_ERR else ""))

    # 1) 登录
    token, err = ensure_token(account, password)
    if err or not token:
        log("❌ 登录失败: " + str(err))
        if "验证码" in str(err):
            log("   验证码自动识别未通过。可选: 补样本提升 OCR, 或设 EF_CAPTCHA_VALUE 人工登录一次缓存 token。")
        push("❌ EasyFrp 登录失败", str(err), "error")
        return 1
    log("✅ 登录成功")

    # 2) 签到前信息
    info = get_userinfo(token)
    score_before = _sign_score(info) if info else None
    if info:
        _w = (info.get("wallet") or {}).get("score")
        log(f"签到前: signScore={score_before} 积分余额={_w} | "
            f"{json.dumps(info, ensure_ascii=False)[:110]}")

    # 3) 签到
    status, detail = do_sign(token, account, password, score_before=score_before)
    time.sleep(1.0)

    # 4) 签到后信息
    info2 = get_userinfo(token)
    recs, today_rec = get_sign_records(token)
    if recs:
        log("近期签到: " + ", ".join(
            f"{r.get('dateOnly')}(+{r.get('score')})" for r in recs[:8]))
    if info2:
        _w = (info2.get("wallet") or {}).get("score")
        log(f"签到后: signScore={_sign_score(info2)} 积分余额={_w}")

    if status == "SUCCESS":
        title, level = "✅ EasyFrp 签到成功", "ok"
    elif status == "ALREADY":
        title, level = "ℹ️ EasyFrp 今日已签到", "info"
    else:
        title, level = "❌ EasyFrp 签到失败", "error"

    # 推送正文: 账号 / 本次结果 / 今日记录 / 积分余额 / 漏签提示
    wallet = (info2 or {}).get("wallet") or {}
    cur_score = wallet.get("score")
    lines = [f"账号 {account}", detail]
    if today_rec:
        lines.append(f"今日已入账 +{today_rec.get('score')} 分 "
                     f"({today_rec.get('createdAt')})")
    if cur_score is not None:
        lines.append(f"当前积分余额 {cur_score}")
    # 漏签检测: 近 7 天里哪些日期没有记录
    if recs:
        signed = {str(r.get("dateOnly")) for r in recs}
        miss = []
        for k in range(1, 7):
            d = time.strftime("%Y-%m-%d", time.localtime(time.time() - k * 86400))
            if d not in signed:
                miss.append(d[5:])
        if miss:
            lines.append(f"⚠️ 近期漏签 {len(miss)} 天: {', '.join(sorted(miss))}")
    content = "\n".join(lines)
    log("📤 " + title)
    push(title, content, level)
    log("EasyFrp 每日签到结束")
    return 0 if status in ("SUCCESS", "ALREADY") else 1


if __name__ == "__main__":
    sys.exit(main())
# ql-scripts（青龙自动脚本仓库）长期记忆

## 项目定位
- **青龙订阅源仓库**：各类每日自动化脚本，青龙面板通过订阅链接拉取。
  GitHub：`https://github.com/haihaigege184/auto-scripts.git`（订阅用）。
- 本地路径 `F:/ai/ql-scripts/`，git 管理，改完 commit + push。
- 约定：每个站点一个子目录 `scripts/<站点>/`；脚本读环境变量、纯 requests、用青龙 `notify` 推送。

## 部署要点（青龙容器）
- SSH：`10.0.0.11` root/liuhai，容器 `ql1`，面板 `http://10.0.0.11:5701`（root/root，token 在 `/ql/data/config/auth.json`）。
- **容器是 Alpine musl**，无二进制 wheel（cv2/onnxruntime 都装不上）→ 见「Alpine 坑」。
- `/usr/bin/python3`（系统 py3.12）pip 坏了（`pyexpat` 符号冲突）；
  **`/usr/local/bin/python3`（py3.11）才可用**。cv2 只在 `/usr/bin/python3` 里。
- 大文件传容器：`docker cp` 不能用 Windows 路径 → 先 SFTP 传到宿主机 `/tmp`，再 `docker cp` 进容器；
  单次 payload >~500KB 会断连，SFTP 最稳（`echo b64 >>` 分块也会被截断，别用）。
- 定时任务 API：`POST /api/crons`；`PUT /api/crons/disable` body 用 `{"ids":[658]}` 数字数组（字符串数组会 400）。

## Alpine musl 坑（已踩两次）
- `opencv-python-headless`：无 musllinux wheel → `apk add py3-opencv`。
- `onnxruntime`：同样无 wheel，`pip install` 直接 "No matching distribution found"（**ddddocr 因此不可用**）。
- 规避：换 Debian 版容器，或把重活放宿主机/本机跑、容器只做 HTTP 调用。

## GOSTC → EasyFrp 签到迁移（2026-10-10，当前主线）
- **背景**：GOSTC 改版，签到迁到 `easyfrp.sian.one`，老域名 `gost.sian.one` 即将弃用。
- **接口调研已完成**（从前端 bundle `system_user_sign-*.js` / `auth-*.js` 反查）：
  - base `https://easyfrp.sian.one/api`（**漏 `/api` 会拿到 SPA 的 index.html**，报 HTTP200 但不是 JSON）
  - `POST /v1/auth/login`、`POST /v1/auth/sign`（body 需 `captchaKey`+`captchaValue`）
  - `POST /v1/auth/captcha` → `{key, bs64}`；`POST /v1/auth/userinfo`；
    `POST /v1/normal/system/user/sign/summary`（**签到记录，必须传 `start`+`end`，格式 YYYY-MM-DD；不传报 `start不能为空`**）
    返回 `{"code":0,"data":[{"dateOnly":"2026-10-19","score":"3","createdAt":"..."}]}`
    —— 判断"今天到底签没签"的**唯一可靠依据**
  - 鉴权头 `Token: <jwt>`（**不是** Authorization: Bearer）；`code:0` 成功 / `code:1` 业务错
  - 积分字段：`wallet.score`=当前积分余额，`signScore`=累计签到积分
  - ⚠️ **签到接口无法区分"验证码错"和"今日已签"**（都返回"验证码错误"）→ **只能查 summary 记录判定**
  - 🩸 **2026-10-19 事故（务必记住）**：旧逻辑用「signScore 没涨」反推「今日已签」，导致
    **10-13 ~ 10-18 多天漏签，却每天推送"已签到"**，积分卡在 29 不动。
    双重根因：① 青龙 DB `Envs` 表 `EF_CAPTCHA_MODE=manual`（10-10 陈旧配置，基于已被推翻的
    "OCR 准确率 0"结论）**覆盖了 env.sh 的 auto** → 全程人工推图无人应答 → 300s 超时；
    ② 超时后"分数没涨"被误判成"已签到"。
    **铁律：任何"分数没涨"都不得推导为"已签到"；只有 summary 里有当日记录才算签成。**
    **另：青龙 `Envs` 表变量优先级高于 `/ql/data/config/env.sh`，改配置两边都要改。**
- **唯一阻碍 = 图形验证码**：4 位数字 + 密集彩色干扰线，登录和签到都要。
  - `captchaKey` 一次性但**可重复提交**，错误响应固定"验证码错误" → 重试成本极低
  - 登录先验验证码再验密码（密码错也返回"验证码错误"）
- **✅ 已跑通（2026-10-10 19:02）**：登录过码 `1966` → 签到过码 `4352` → **+5 积分**。
  **密码与老平台一致**（用户已确认）。
- **✅ 人工过码闭环 + 插件拆分（2026-10-11 定稿）**：
  - 过码能力**已从 `ql-notify` 拆到独立插件 `easyfrp`**（端口 **13004**）：
    `POST /webhook/captcha`（发图）+ `GET .../result`（轮询取答案）+ `GET .../pending`（诊断）。
    `ql-notify` 回归**纯通知**（只剩 `POST /webhook/ql`，13002，captcha 路由已 404）。
    拆分原因：ql-notify 定位是"青龙通知"，背负过码导致名实不符。
  - **两者都是标准 SEA 插件**：`extends BasePlugin`（`require('../base-plugin')`），
    实现 `onEnable/onDisable/onMessage`；部署于 `/root/sea2/plugins/<name>/index.js`，
    目录名即插件名，`core/plugin-manager.js` 扫描 `plugins/*/index.js` **自动加载、无白名单/注册清单**
    （新建目录即注册，无需改 config.json）。
    仓库副本 `ql-scripts/ql-notify/` 与 `ql-scripts/easyfrp/` 均已纳入 git。
  - 命令入口走框架 `onMessage` 钩子（仅私聊 + 仅 superAdmin），但**动作是调青龙 API**
    （`PUT /api/crons/run`，body **裸数组** `[659]`）而非直接跑脚本 —— 刻意避免两套调度。
  - **QQ 命令主动发起**：私聊发「过码/签到/补签/gostc/easyfrp」→ 触发青龙任务 659
  - 安全：仅私聊 + 仅 superAdmin + `^\d{4}$` + 随机 id + 10min TTL
  - 青龙侧 env：`EF_CAPTCHA_WEBHOOK=http://172.17.0.1:13004`（过码）、
    `MS_WEBHOOK_URL=http://172.17.0.1:13002/webhook/ql`（结果通知）。
    ⚠️ 后者漏配时脚本只打印「无可用推送渠道, 仅本地日志」（曾长期如此）。
- **✅ OCR 已打通，签到全自动（2026-10-11 定稿）**：
  | 通道 | 输出「4位纯数字」比例 | 该条件下的准确率 |
  |---|---|---|
  | raw 原图 | 75.0% | **100%**（24/24）|
  | bright 亮度去彩线 | 90.6% | **96.6%**（28/29）|
  非 4 位输出（含字母/位数不对）**准确率 0%** —— 这本身就是免费的高置信信号。
  **策略：只在服务标记 `clean` 时提交，`clean=false` 就换图**（不浪费提交轮次）。
  实测：clean 率 93.3%、clean 命中 100%、平均 1.07 张图；真实签到 1 轮命中 +9 积分、12 秒。
- **🔴 重大纠正 —— 别再引用"ddddocr 29%、不达标、已停用"**：
  那个 29% 是拿 `ef_samples/` 72 张**人工标注**样本测的，而该批标注**约 30% 有误**。
  用坏 ground truth 评估，会把正确识别也判成错 → 冤枉停用了一条完全可用的路线。
  **正确评估法 = 服务端 oracle**：登录接口先验验证码再验密码、`captchaKey` 可重复提交，
  于是"提交后没返回验证码错误" == "OCR 正确" —— **零人工标注、全自动可测**。
  `ef_eval_ocr.py` 即此工具；用它实测 raw 真实准确率 80%、bright 87.5%。
- **自研 cv2 路线（掩膜 + DP 切分 + 模板匹配）**：训练集 100% / 线上 0%，过拟合，**不要再投入**。
  另试过形态学开运算（更糊）、颜色聚类提字（70%），均不如「亮度门限 + ddddocr」。
- **架构（2026-10-11 起容器化）**：Docker 容器 `ef-ocr`，镜像
  `ghcr.io/haihaigege184/easyfrp-ocr:latest`（**公开，匿名可拉**），
  源码公开仓库 `https://github.com/haihaigege184/easyfrp-ocr`（GitHub Actions 自动构建）。
  端口 13003、双通道 raw+bright；青龙容器经 `http://172.17.0.1:13003/ocr` 调用（地址未变，零改动迁移）。
  旧宿主机 systemd `ef-ocr` 已 disable（unit 保留回滚用，头部标 DEPRECATED）。
  更新镜像：`docker pull ghcr.io/haihaigege184/easyfrp-ocr:latest && docker rm -f ef-ocr &&`
  `docker run -d --name ef-ocr --restart unless-stopped -p 13003:13003 ghcr.io/haihaigege184/easyfrp-ocr:latest`
- **当前状态**：青龙 `659 EasyFrp签到-新平台` 每日 **`0 7 * * *`**（脚本内再随机 sleep 60~3480s
  → 实际落在 7:01~7:58，规避固定时间特征；非 7 点时段视为手动触发、立即执行）；
  env（`/ql/data/config/env.sh`）：`EF_CAPTCHA_MODE=auto`、`EF_OCR_URL=http://172.17.0.1:13003/ocr`、
  `EF_OCR_TRY=12`、`EF_MAX_TRY=15`、`EF_HUMAN_TRY=1`、`EF_UNSURE_MAX=8`。
  12 轮 OCR 全败概率 ≈1e-14 → 人工过码仅理论兜底、实际不触发（通道保留可用）。老平台 `644` 保底仍启用。
- **已修的隐藏 bug**：`EasyFrp签到.py` 原先"本地 cv2 缺失就降级人工过码"，而容器 Alpine 本就没 cv2
  → 会把主力 OCR 通道整条废掉。现在只有"cv2 缺失**且**未配 `EF_OCR_URL`"才降级。
- **踩坑（2026-10-19 修正认知）**：~~青龙 task 不注入 Envs 表变量~~ —— **错的**。
  青龙**会注入 `Envs` 表变量，且优先级高于 `/ql/data/config/env.sh`**；
  改配置必须两边都改，否则 DB 里的旧值会静默覆盖文件。
  `/api/envs` 更新 body 是**单个对象**（数组会 400 `"value" must be of type object`）；
  `/api/crons` 更新 body 也是**单个对象**（`{id,name,command,schedule}`），
  `/api/crons/run` 才是裸数组 `[659]`。
- 资产：`ef_ocr_service.py`/`ef-ocr.service`（**已迁容器化，仅历史快照，改动请改新仓库**）、
  `ef_eval_ocr.py`（评估工具）、`ef_samples/` 72 张图（**标注不可信，约 30% 有误，勿用于评估**）。

## 1ms（毫秒镜像 1ms.run）签到
- **演进史**：独立目录 `F:/ai/1ms-checkin/`（8-22 起，已归档）→ 并入 `scripts/1ms/`。
- **🔴 天御验证码现状（2026-09-02 起未变）**：
  - headless playwright 被天御 **100% 拒**，别再走纯 headless 路线。
  - 方案：`launch_browser(p)` 三级回退（CDP 接入真浏览器 → 容器内自起真实 chromium → playwright 兜底）。
  - CDP 模式只能 `disconnect()` 不能 `close()`（会杀掉用户真浏览器）——已封装 `_close(b, is_cdp)`。
- **2026-10-10 发现的配置 bug**：青龙 `647` 命令是 `task .../checkin_slide.py`（**无参数**），
  每天只跑 selftest 自检，**从未真正执行 `--checkin` 端到端过码**。修法：命令加 `--checkin`。
  容器环境已齐备（chromium + Xvfb :99 + xdotool + Noto CJK + cv2，CDP 9222 已开，env `CHROME_CDP_URL` 已配）。
- 待办：改对命令后实跑，验证滑块/点击顺序型能否过码。

## 配套工具：crackTCaptcha（F:/ai/crackTCaptcha）
- 腾讯 TCaptcha 求解器，支持 slider/word_click/icon_click/image_select，纯 HTTP + jsdom 跑 TDC.js。
- 当前 ql-scripts 走「真浏览器 CDP」路线后为备选求解器，保留。

## 协作偏好（承接用户全局）
- 结论先行、表格/编号清单、信息密度高；自我核对补齐后一次性交付，不要逐条问。
- 遇到需要大量试错的攻关，**及时汇报中间结论与选项**，不要独自死磕数百轮。
## 2026-11-04 核查：EasyFrp 签到状态
- **结论：签到每天都在成功，没有失败。** 任务 #659 `EasyFrp签到-新平台`（`0 7 * * *`），连续 8 天全中：
  11-03(+1)/11-02(+6)/11-01(+10)/10-31(+7)/10-30(+3)/10-29(+8)/10-28(+1)/10-27(+6)。
  11-03 日志：登录成功 → OCR raw=8081 bright=8081 clean=True → 第1轮签到成功 +1 → 服务端记录确认 → 余额 119→120。
- 通知确实到 QQ：ql-notify `target admin=382740461`（海哥 QQ），bot 日志 `EasyFrp 签到成功` 推送到达 11 次。
- ⚠️ 日志里 `无推送渠道，请检查通知变量是否正确` 是**青龙框架自带 notify**（Bark/Telegram/Server酱等全未配）的噪音，
  **不是脚本推送失败**；脚本走自建 webhook `MS_WEBHOOK_URL=...:13002/webhook/ql` 返回 HTTP 200，已私发 QQ。
- 真实隐患（与成败无关）：**easyfrp SEA2 插件（端口 13004）当前 DOWN**（13004_DOWN）。该插件仅用于 OCR 失败的人工过码兜底，
  现 auto 模式 + ef-ocr 容器(13003, healthy) 每天 clean=True 直过，从未触发兜底，故不影响日常签到；
  但 OCR 若翻车则无人兜底。待查为何没加载（index.js 报错 or 插件目录未扫到）。

## 2026-11-08 修正：EasyFrp 签到 11-06 起实际失败（之前 11-04 的判断有误）
- **真相**：11-04/11-05 还成功(+1/+6)，但 **ef-ocr 容器 11-05 下午被 OOM/SIGKILL 杀掉(Exit 137)，且 Restart=no 无重启策略，从此一直死着**。
  结果 11-06/07/08 连续失败（日志 `[ocr] 宿主机服务不可用(URLError)` ×12 → ❌ 签到失败，余额卡在 127 不动）。
  用户 11-08 反馈"一直失败"属实，我此前基于 11-03 日志的"一直成功"结论是过期错误判断。
- **修复(已验证)**：`docker start ef-ocr` + `docker update --restart=unless-stopped ef-ocr`（关键：加了自动重启策略，
  以后再被杀会自动拉起，不会死透）。端口 13003 恢复 LISTEN，health `{"ok":true,"loaded":true}`。
- **验证**：在 ql1 容器内 `task .../EasyFrp签到.py` 手动跑（09:06），OCR 双通道 clean=True，签到成功 +3，余额 127→130，
  ✅ 成功 + webhook 200。今日(11-08) 07:00 那次仍是失败旧日志，但手动补签已成功。
- **剩余**：easyfrp SEA2 插件(13004)仍 DOWN，仅作 OCR 翻车兜底，现 OCR 正常故不影响；若要补兜底可后续修。
- **教训**：判断"是否成功"必须看**当前最新日志**，不能拿几天前的日志当结论。

## 2026-12-24 修复：EasyFrp 又停签 5 天（12-19 ~ 12-23）
- **根因**：12-18 11:47 宿主机重启后 ef-ocr 容器 11:54 再次被杀（Exit 137），且容器 RestartPolicy 又是 `no`（11-08 设的 unless-stopped 没保住）→ 死了 5 天。12-19 起每天 12 轮 OCR 全报 `宿主机服务不可用(URLError)`，签到全失败，余额卡 332。
- **修复**：`docker update --restart=unless-stopped ef-ocr` + `docker start ef-ocr`，health `loaded:true` 恢复；
  另加看门狗 cron：`*/5 * * * * curl -sf -m 5 http://127.0.0.1:13003/health >/dev/null || docker start ef-ocr >> /root/ef-ocr_watchdog.log 2>&1`
  08:20 手动补签 659：OCR raw=1833 clean=True → 第 1 轮成功 +2，余额 332→334。
- **顺手修的 bug**：`solve_captcha()` 原来只读全局 `captcha_mode()`，auto 模式第 13 轮起转人工时仍在调 OCR（OCR 挂了返回 no_ocr），被误计成「人工过码连续失败 1 次」。已改为把调用点的 `use_mode` 传入（`mode=use_mode`）；已部署 ql1（备份 `.bak-20261224-manualfix`）并 push。
- 排障顺序：`curl 127.0.0.1:13003/health`（OCR）→ `curl 127.0.0.1:13004/health`（过码插件）→ `docker exec ql1 curl 172.17.0.1:13003/health`（容器互通）。

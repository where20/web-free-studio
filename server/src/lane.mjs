import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { Page, sleep } from "./cdp.mjs";
import { getBrowser } from "./chrome.mjs";
import { ASSET_DIR, UPSTREAM, providerConfig } from "./config.mjs";
import { readCookies, writeCookies } from "./cookies.mjs";

/** ego 连续失败多少次后进入冷却，以及冷却时长 */
const EGO_FAIL_THRESHOLD = Number(process.env.EGO_FAIL_THRESHOLD || 3);
const EGO_COOLDOWN_MS = Number(process.env.EGO_COOLDOWN_MS || 60_000);

export class AuthError extends Error {
  constructor(message = "未登录或登录已失效") {
    super(message);
    this.code = "unauthorized";
  }
}

export class ChallengeError extends Error {
  constructor(message = "该网络需要人机验证") {
    super(message);
    this.code = "challenge_required";
  }
}

export class UpstreamError extends Error {
  constructor(message, { status = 0, code = "", payload = null } = {}) {
    super(message);
    this.code = code || "upstream_error";
    this.status = status;
    this.payload = payload;
  }
}

export function jsFetchExpr(apiPath, { method = "GET", headers = {}, body = null } = {}) {
  const opts = {
    method,
    headers: { Accept: "application/json, text/plain, */*", ...headers },
    credentials: "include",
    cache: "no-store",
  };
  if (body !== null && body !== undefined) opts.body = body;
  // 页内 fetch 必须自带超时：网络卡住时 evaluate 会一直挂着，把整个账号车道拖死
  return `(async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 25000);
    try {
      const r = await fetch(${JSON.stringify(apiPath)}, { ...${JSON.stringify(opts)}, signal: ctl.signal });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, json, text: text.length > 4000 ? text.slice(0, 4000) : text };
    } catch (e) {
      return { status: 0, json: null, text: String(e && e.message || e), aborted: true };
    } finally {
      clearTimeout(timer);
    }
  })()`;
}

/** cookie 罐指纹：内容没变就不必再往浏览器里灌一遍（省 6~14 次 CDP 往返/次调用） */
export function jarSigOf(jar) {
  if (!Array.isArray(jar) || !jar.length) return "";
  const s = jar
    .map((c) => `${c.name}=${c.value}`)
    .sort()
    .join(";");
  return createHash("sha1").update(s).digest("hex").slice(0, 16);
}

/** 把多个 api 调用拼成一次页内脚本：一次 spawn 拿回全部响应（每个仍各自带 25s 超时） */
export function batchExpr(apis) {
  const steps = apis
    .map((a) => `  out.push(await (${jsFetchExpr(a.path, a.opts || {})}));`)
    .join("\n");
  return `(async () => {
  const out = [];
${steps}
  return out;
})()`;
}

/** 两个后端共用的业务逻辑：只要求子类实现 exec(expr) */
class BaseLane {
  constructor(account) {
    this.account = account;
    this.accountId = account.id;
    this.locked = Promise.resolve();
  }

  /** 平台差异配置：默认 paba，Dreamina 走字节 passport 体系 */
  get cfg() {
    return providerConfig(this.account);
  }

  get backend() {
    return this.account.backend || "chrome";
  }

  run(fn) {
    const next = this.locked.then(fn, fn);
    this.locked = next.catch(() => {});
    return next;
  }

  /** 该账号当前保存的 cookie（用于注入浏览器） */
  async cookies() {
    return readCookies(this.accountId);
  }

  /** 从浏览器回读 cookie 并落盘（登录/换号后调用） */
  async captureCookies() {
    const rows = await this.readBrowserCookies();
    if (rows.length) await writeCookies(this.accountId, rows, this.account.provider);
    return rows;
  }

  /** 把一次页内 fetch 的返回映射成业务数据 / 标准错误（api 与 batch 共用） */
  interpret(payload) {
    if (!payload || typeof payload.status !== "number") throw new UpstreamError("上游响应异常");
    const { status, json } = payload;
    if (status === 0) {
      // 页内请求超时/被中断：后台重置页面，下次调用换新标签页
      this.resetPage?.().catch(() => {});
      throw new UpstreamError(`上游请求超时（${payload.text || "no response"}）`, {
        status: 0,
        code: "timeout",
        payload,
      });
    }
    // 登录态失效：这次注入的 cookie 罐作废，下次调用强制重灌后再试
    if (status === 401) {
      this.invalidateInject?.();
      throw new AuthError(json?.error?.message);
    }
    if (status === 403 && json?.error?.code === "challenge_required") {
      throw new ChallengeError(json.error.message);
    }
    if (status >= 400) {
      throw new UpstreamError(json?.error?.message || `HTTP ${status}`, {
        status,
        code: json?.error?.code,
        payload: json,
      });
    }
    return json;
  }

  async api(apiPath, opts = {}) {
    return this.interpret(await this.exec(jsFetchExpr(apiPath, opts)));
  }

  /**
   * 身份 + 任务列表一次拿回（同步的高频路径）。
   * 合并成单次 exec：ego 每次调用有 ~0.9s 固定开销，两次调用等于白烧一次冷启。
   * me 失败照旧抛错（账号真的掉了）；list 失败只带回 listError，不推翻 me 的在线判定。
   */
  async meAndList(limit = 40) {
    return this.run(async () => {
      const go = async () => {
        const out = await this.exec(
          batchExpr([{ path: this.cfg.mePath }, { path: `/v1/videos?limit=${limit}` }]),
        );
        if (!Array.isArray(out) || out.length !== 2) throw new UpstreamError("批量响应异常");
        const me = this.interpret(out[0]);
        let list = null;
        let listError = null;
        try {
          list = this.interpret(out[1]);
        } catch (e) {
          if (e instanceof ChallengeError || e instanceof AuthError) throw e;
          listError = e;
        }
        return { me, list, listError };
      };
      try {
        return await go();
      } catch (e) {
        // 人机验证：过一次验证页再重跑整批
        if (e instanceof ChallengeError) {
          const ok = await this.solveChallenge();
          if (ok) return go();
        }
        // 401 的「重灌 cookie 再试」在 exec 层做过，这里不再重试，避免来回打转
        throw e;
      }
    });
  }

  async call(apiPath, opts = {}) {
    return this.run(async () => {
      try {
        return await this.api(apiPath, opts);
      } catch (e) {
        if (e instanceof ChallengeError) {
          const ok = await this.solveChallenge();
          if (!ok) throw e;
          return this.api(apiPath, opts);
        }
        throw e;
      }
    });
  }

  async me() {
    const raw = await this.call(this.cfg.mePath);
    // 各平台身份接口形状不同，统一成 { ok, user_id, ...raw }
    const parsed = this.cfg.parseMe(raw) || {};
    return { ...raw, ...parsed };
  }
  listTasks(limit = 40) {
    return this.call(`/v1/videos?limit=${limit}`);
  }
  getTask(id) {
    return this.call(`/v1/videos/${encodeURIComponent(id)}`);
  }
  createVideo(payload, { idempotencyKey } = {}) {
    return this.call("/v1/videos/generations", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey || crypto.randomUUID(),
      },
      body: JSON.stringify(payload),
    });
  }
  deleteTask(id) {
    return this.call(`/v1/videos/${encodeURIComponent(id)}`, { method: "DELETE" });
  }
  cancelTask(id) {
    return this.call(`/v1/videos/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  }
  prices() {
    return this.call("/v1/videos/prices");
  }

  async mirror(task) {
    const id = task.request_id || task.id;
    const day = new Date((task.created_at || Date.now() / 1000) * 1000).toISOString().slice(0, 10);
    const dir = path.join(ASSET_DIR, day);
    await fs.mkdir(dir, { recursive: true });
    const out = path.join(dir, `${id}.mp4`);
    const thumbOut = path.join(dir, `${id}.jpg`);
    // 旁车元数据：每个成片旁边放一份上游原始 JSON，离线也查得到当时的参数
    const metaOut = path.join(dir, `${id}.json`);
    await fs.writeFile(metaOut, JSON.stringify(task, null, 1)).catch(() => {});

    let bytes = 0;
    const existed = await fs.stat(out).catch(() => null);
    if (existed && existed.size > 0) bytes = existed.size;
    else {
      const cdn = task.video?.cdn_url;
      try {
        // 首试限时 120s：健康的 CDN 直链几秒内就能下完（实测 1.5MB/数秒），
        // 而被限速到几 KB/s 的死链 600s 也下不完，等满纯属浪费队列时间
        bytes = cdn && cdn.startsWith(UPSTREAM.contentHost)
          ? await downloadTo(cdn, out, 120_000)
          : await this.downloadViaLane(id, out);
      } catch (e) {
        // CDN 直链失效时回落到带 Cookie 的 /content（302 到新的 CDN 地址）
        if (cdn) bytes = await this.downloadViaLane(id, out);
        else throw e;
      }
    }

    let thumbBytes = 0;
    const thumb = task.video?.thumb_url;
    if (thumb) {
      const t = await fs.stat(thumbOut).catch(() => null);
      thumbBytes = t && t.size > 0 ? t.size : await downloadTo(thumb, thumbOut).catch(() => 0);
    }
    return { dir, video: out, thumb: thumbOut, meta: metaOut, bytes, thumbBytes };
  }

  async downloadViaLane(id, out) {
    // ego 页内 evaluate 有 15s 硬上限（setDefaultTimeout 也改不掉）。
    // 快路径：只借页面解析 /content 的 302 重定向拿新鲜 CDN 直链（秒级），Node 直接下公开 CDN。
    // 慢路径：/content 直接 200 返回本体（CDN 直链失效时的常见形态，尤其停机后补镜像的旧任务），
    // 页内后台启动下载（立即返回、不受 evaluate 超时约束）→ 轮询完成 → 分片读出。
    const info = await this.exec(
      `(async () => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 12000);
        const r = await fetch("/v1/videos/${id}/content", { credentials: "include", redirect: "follow", signal: ctl.signal });
        clearTimeout(timer);
        const ct = r.headers.get("content-type") || "";
        try { await r.body?.cancel(); } catch {}
        return { url: r.url, status: r.status, type: ct };
      })()`,
      30_000,
    ).catch(() => null);
    if (info && info.status < 400 && info.url && info.url.startsWith(UPSTREAM.contentHost)) {
      return downloadTo(info.url, out, 600_000);
    }
    return this.downloadInPage(id, out);
  }

  /** 页内分片下载：后台 fetch 存 window.__dl，轮询完成后按 1MB 分片读出 base64 */
  async downloadInPage(id, out) {
    const started = await this.exec(
      `(() => {
        if (window.__dl) { try { window.__dl.ctl.abort(); } catch (e) {} }
        const ctl = new AbortController();
        const d = { done: false, len: 0, err: null, buf: null, ctl };
        window.__dl = d;
        fetch("/v1/videos/${id}/content", { credentials: "include", signal: ctl.signal })
          .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); })
          .then((b) => { d.buf = b; d.len = b.byteLength; d.done = true; })
          .catch((e) => { d.err = String((e && e.message) || e); d.done = true; });
        return { started: true };
      })()`,
      30_000,
    );
    if (!started?.started) throw new UpstreamError("页内下载启动失败");
    const cleanup = () =>
      this.exec(`(() => { if (window.__dl) { try { window.__dl.ctl.abort(); } catch (e) {} delete window.__dl; } return true; })()`, 30_000).catch(() => {});

    const deadline = Date.now() + 600_000;
    let st = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5_000));
      st = await this.exec(
        `(() => { const d = window.__dl; return d ? { done: d.done, len: d.len, err: d.err } : { gone: true }; })()`,
        30_000,
      );
      if (st?.gone) throw new UpstreamError("页内下载状态丢失（页面被导航重置）");
      if (st?.err) { await cleanup(); throw new UpstreamError(`页内下载失败：${st.err}`); }
      if (st?.done) break;
    }
    if (!st?.done) { await cleanup(); throw new UpstreamError("页内下载超时（10 分钟）"); }
    const total = st.len || 0;
    if (!total) { await cleanup(); throw new UpstreamError("页内下载结果为空"); }

    const CHUNK = 1_000_000;
    const parts = [];
    for (let off = 0; off < total; off += CHUNK) {
      const len = Math.min(CHUNK, total - off);
      const b64 = await this.exec(
        `(() => {
          const b = new Uint8Array(window.__dl.buf, ${off}, ${len});
          let s = "";
          for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
          return btoa(s);
        })()`,
        60_000,
      );
      if (typeof b64 !== "string" || !b64) {
        await cleanup();
        throw new UpstreamError(`分片读取失败 @${off}`);
      }
      parts.push(Buffer.from(b64, "base64"));
    }
    await cleanup();
    const buf = Buffer.concat(parts);
    if (buf.length !== total) throw new UpstreamError(`分片长度不符 ${buf.length}/${total}`);
    const tmp = `${out}.part`;
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, out);
    return buf.length;
  }
}

/** 后端 A：本机 Chrome（每个账号独立 user-data-dir / 独立调试端口） */
export class ChromeLane extends BaseLane {
  constructor(account) {
    super(account);
    this.page = null;
  }

  get browser() {
    return getBrowser(this.accountId, { headless: this.account.headless !== false });
  }

  async ensurePage() {
    if (this.page && !this.page.closed) {
      try {
        await this.page.evaluate("1");
        return this.page;
      } catch {
        this.page = null;
      }
    }
    const browser = this.browser;
    if (!(await browser.alive())) await browser.launch();
    this.page = await Page.open(browser.port, this.cfg.videoPage);
    await this.waitOrigin();
    const jar = await this.cookies();
    if (jar.length) {
      await this.applyCookieJar(jar, this.page).catch(() => {});
      await this.page.reload({ timeoutMs: 30_000 }).catch(() => {});
      await this.waitOrigin();
    }
    return this.page;
  }

  async waitOrigin(timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const r = await this.page.evaluate("({ href: location.href, ready: document.readyState })").catch(() => null);
      const v = r?.result?.value ?? r?.value;
      if (v && v.href?.startsWith(this.cfg.origin) && v.ready !== "loading") return true;
      await sleep(200);
    }
    throw new Error(`页面未能进入 ${this.cfg.origin} 域`);
  }

  async readBrowserCookies() {
    const page = await this.ensurePage();
    await page.send("Network.enable");
    const res = await page.send("Network.getAllCookies");
    return (res.cookies || [])
      .filter((c) => this.cfg.cookieDomainRe.test(c.domain))
      .map((c) => ({
        name: c.name,
        value: c.value,
        path: c.path,
        domain: c.domain,
        httpOnly: c.httpOnly,
        secure: c.secure,
        expires: c.expires > 0 ? Math.floor(c.expires) : undefined,
      }));
  }

  async applyCookieJar(jar, pageArg = null) {
    const page = pageArg || (await this.ensurePage());
    await page.send("Network.enable");
    for (const n of this.cfg.cookieNames) {
      await page.send("Network.deleteCookies", { name: n, url: this.cfg.cookieSetUrl }).catch(() => {});
    }
    const isDreamina = this.cfg.id === "dreamina";
    for (const c of jar) {
      await page
        .send("Network.setCookie", {
          name: c.name,
          value: c.value,
          url: this.cfg.cookieSetUrl,
          // Paba 保持历史行为（强制 httpOnly/secure、不传 domain）；
          // 字节 passport 的 secure/httpOnly/domain 各异，必须原样注入才生效
          ...(isDreamina
            ? {
                path: c.path || "/",
                httpOnly: c.httpOnly !== false,
                secure: c.secure !== false,
                ...(c.domain ? { domain: c.domain } : {}),
              }
            : { path: "/", httpOnly: true, secure: true }),
          ...(c.expires ? { expires: c.expires } : {}),
        })
        .catch(() => {});
    }
  }

  async loginWithPassword(email, password) {
    if (!this.cfg.loginPath) {
      throw Object.assign(new Error(`${this.cfg.id} 不支持密码登录（字节登录有滑块验证），请改用 Cookie 导入或 ego 接管`), {
        code: "login_unsupported",
      });
    }
    const page = await this.ensurePage();
    await page.send("Network.enable");
    for (const n of this.cfg.cookieNames) {
      await page.send("Network.deleteCookies", { name: n, url: this.cfg.cookieSetUrl }).catch(() => {});
    }
    const res = await page.evaluate(
      jsFetchExpr(this.cfg.loginPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      }),
    );
    const payload = res?.result?.value ?? res?.value;
    if (!payload || payload.status >= 400 || payload.json?.ok === false) {
      const msg = payload?.json?.error?.message || payload?.json?.error || "登录失败";
      throw Object.assign(new Error(typeof msg === "string" ? msg : JSON.stringify(msg)), {
        code: payload?.json?.error?.code || "login_failed",
      });
    }
    const cookies = await this.readBrowserCookies();
    if (!cookies.some((c) => c.name === this.cfg.identityCookie)) throw new Error("登录后没有拿到会话 cookie");
    await writeCookies(this.accountId, cookies, this.account.provider);
    return payload.json;
  }

  async exec(expr, timeoutMs = 60_000) {
    const page = await this.ensurePage();
    const res = await page.evaluate(expr, { timeoutMs });
    return res?.result?.value ?? res?.value;
  }

  async solveChallenge({ timeoutMs = 150_000 } = {}) {
    if (!this.cfg.challengePage) throw new Error(`${this.cfg.id} 无独立验证页，请在浏览器内完成验证后重新同步`);
    const page = await this.ensurePage();
    await page.goto(this.cfg.challengePage, { timeoutMs: 45_000 });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const r = await page
        .evaluate(`(() => { const m = document.getElementById('h3c-msg'); return { ok: m ? m.className.includes('ok') : false }; })()`)
        .catch(() => null);
      const v = r?.result?.value ?? r?.value;
      if (v?.ok) {
        await page.goto(this.cfg.videoPage, { timeoutMs: 45_000 });
        await sleep(400);
        return true;
      }
      await sleep(500);
    }
    return false;
  }
}

/**
 * 后端 B：ego-browser（ego-lite 常驻浏览器）。
 * 每个账号一个独立 taskSpace；在同一台机器上跑多份 ego 服务时可用 EGO_SERVER 前缀隔离。
 */
export class EgoLane extends BaseLane {
  constructor(account) {
    super(account);
    this.spaceName = `fs-${account.id}`;
    // 已灌进浏览器的 cookie 罐指纹。ego 的 taskSpace 是常驻浏览器上下文，
    // cookie 一旦写进去就一直在，同一份 jar 不需要每次调用重灌。
    this._injectedSig = null;
    // 连续失败计数 + 冷却窗口：ego 挂掉时不要每 45s 再 spawn 一个必死进程
    this._failStreak = 0;
    this._cooldownUntil = 0;
  }

  /** cookie 罐变了 / 401 之后：作废注入指纹，下次调用强制重灌 */
  invalidateInject() {
    this._injectedSig = null;
  }

  get bin() {
    return process.env.EGO_BIN || "ego-browser";
  }

  execRaw(script, timeoutMs = 300_000) {
    const args = [];
    if (process.env.EGO_SERVER) args.push(`--ego-server-name=${process.env.EGO_SERVER}`);
    args.push("nodejs", "-e", script);
    return new Promise((resolve, reject) => {
      let child = null;
      let settled = false;
      const done = (fn, v) => {
        if (settled) return;
        settled = true;
        fn(v);
      };
      // 硬超时：ego CLI 可能忽略 SIGTERM，必须自己兜一层 SIGKILL + reject
      const hard = setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {}
        done(reject, new Error(`ego 调用超时（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      child = execFile(
        this.bin,
        args,
        { timeout: timeoutMs, maxBuffer: 512 * 1024 * 1024, env: process.env },
        (err, stdout, stderr) => {
          clearTimeout(hard);
          if (settled) return;
          const combined = `${stdout || ""}\n${stderr || ""}`;
          const line = combined
            .split("\n")
            .reverse()
            .find((l) => l.trimStart().startsWith("__FS__"));
          if (!line) {
            return done(
              reject,
              new Error(`ego-browser 未返回结果：${(stderr || stdout || err?.message || "").slice(0, 400)}`),
            );
          }
          try {
            done(resolve, JSON.parse(line.trimStart().slice("__FS__".length)));
          } catch {
            done(reject, new Error("ego-browser 返回结果解析失败"));
          }
        },
      );
    });
  }

  /** 页面卡死/被关时，重建该账号的 tab，再重试一次 */
  async resetPage() {
    const script = `
const SPACE = ${JSON.stringify(this.spaceName)};
const entry = (await listTaskSpaces()).find((s) => s.name === SPACE);
const task = entry ? await taskSpace(entry.id) : await taskSpace(SPACE);
for (const p of await task.pages()) { try { await p.close(); } catch {} }
const page = await task.newPage();
await page.goto(${JSON.stringify(this.cfg.videoPage)}, { timeout: 45000 });
console.log("__FS__" + JSON.stringify({ ok: true }));
`;
    const out = await this.execRaw(script, 90_000);
    // 新 tab 的上下文可能被重置过，cookie 指纹作废，下次强制重灌
    this._injectedSig = null;
    return out;
  }

  /** 连续失败到阈值就进冷却：宁可明确报「通道不可用」，也不要反复 spawn 必死进程 */
  tripBreaker(e) {
    this._failStreak += 1;
    if (this._failStreak >= EGO_FAIL_THRESHOLD) {
      this._cooldownUntil = Date.now() + EGO_COOLDOWN_MS;
      this._failStreak = 0;
      return Object.assign(
        new Error(
          `ego 通道连续失败，冷却 ${Math.round(EGO_COOLDOWN_MS / 1000)}s：${e.message}`,
        ),
        { code: "ego_cooldown" },
      );
    }
    // 未到阈值：后台重建标签页，本次直接失败，避免把车道拖成几分钟
    this.resetPage?.().catch(() => {});
    return e;
  }

  async exec(expr, timeoutMs = 60_000) {
    const wait = this._cooldownUntil - Date.now();
    if (wait > 0) {
      throw Object.assign(
        new Error(`ego 通道冷却中（${Math.ceil(wait / 1000)}s 后自动恢复）`),
        { code: "ego_cooldown" },
      );
    }
    try {
      // 参考素材的 data URL 可能有几 MB，塞进 -e 参数会撞 ARG_MAX：改走临时文件
      let out;
      if (expr.length > 120_000) {
        const tmp = path.join(os.tmpdir(), `fs-expr-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
        await fs.writeFile(tmp, expr, "utf8");
        try {
          out = await this.execOnceFromFile(tmp, timeoutMs);
        } finally {
          await fs.rm(tmp, { force: true }).catch(() => {});
        }
      } else {
        out = await this.execOnce(expr, timeoutMs);
      }
      this._failStreak = 0;
      return out;
    } catch (e) {
      throw this.tripBreaker(e);
    }
  }

  /** 当前浏览器里 paba.tv 的 cookie */
  async readBrowserCookies() {
    const script = `
const SPACE = ${JSON.stringify(this.spaceName)};
const entry = (await listTaskSpaces()).find((s) => s.name === SPACE);
const task = entry ? await taskSpace(entry.id) : await taskSpace(SPACE);
let page = (await task.pages())[0] || (await task.newPage());
await page.cdp("Network.enable");
const res = await page.cdp("Network.getAllCookies");
const rows = (res.cookies || []).filter((c) => ${this.cfg.cookieDomainRe.toString()}.test(c.domain)).map((c) => ({
  name: c.name, value: c.value, path: c.path, domain: c.domain,
  httpOnly: c.httpOnly, secure: c.secure, expires: c.expires > 0 ? Math.floor(c.expires) : undefined,
}));
console.log("__FS__" + JSON.stringify(rows));
`;
    const out = await this.execRaw(script, 60_000);
    return Array.isArray(out) ? out : [];
  }

  /** 用邮箱密码在该账号的环境里登录，成功后回读 cookie */
  async loginWithPassword(email, password) {
    if (!this.cfg.loginPath) {
      throw Object.assign(new Error(`${this.cfg.id} 不支持密码登录（字节登录有滑块验证），请改用 Cookie 导入或 ego 接管`), {
        code: "login_unsupported",
      });
    }
    const expr = jsFetchExpr(this.cfg.loginPath, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const payload = await this.execOnce(expr, 60_000, { clear: true });
    if (!payload || payload.status === 0) {
      throw new UpstreamError(`登录请求失败：${payload?.text || "无响应"}`);
    }
    if (payload.status >= 400 || payload.json?.ok === false) {
      const msg =
        payload.json?.error?.message ||
        payload.json?.error ||
        `登录失败（HTTP ${payload.status}）`;
      throw Object.assign(new Error(typeof msg === "string" ? msg : JSON.stringify(msg)), {
        code: payload.json?.error?.code || "login_failed",
      });
    }
    const cookies = await this.readBrowserCookies();
    if (!cookies.some((c) => c.name === this.cfg.identityCookie)) {
      throw new Error("登录后没有拿到会话 cookie");
    }
    await writeCookies(this.accountId, cookies, this.account.provider);
    return payload.json;
  }

  /**
   * 生成 ego 脚本里「导航到平台 + 注入 cookie」的公共片段。
   * Paba 保持历史行为（强制 path/httpOnly/secure、不传 domain），
   * 字节 passport 的 cookie 属性各异，按原始属性注入才生效。
   */
  egoInjectBlock(jar, inject) {
    const cfg = this.cfg;
    const raw = cfg.id === "dreamina";
    return `
const cur = await page.url();
if (!String(cur).startsWith(${JSON.stringify(cfg.origin)})) {
  await page.goto(${JSON.stringify(cfg.videoPage)}, { timeout: 60000 });
}
if (${inject ? "true" : "false"}) {
  await page.cdp("Network.enable");
  for (const n of ${JSON.stringify(cfg.cookieNames)}) {
    try { await page.cdp("Network.deleteCookies", { name: n, url: ${JSON.stringify(cfg.cookieSetUrl)} }); } catch {}
  }
  for (const c of JAR) {
    try {
      await page.cdp("Network.setCookie", {
        name: c.name, value: c.value, url: ${JSON.stringify(cfg.cookieSetUrl)},
        ...(${raw}
          ? { path: c.path || "/", httpOnly: c.httpOnly !== false, secure: c.secure !== false, ...(c.domain ? { domain: c.domain } : {}) }
          : { path: "/", httpOnly: true, secure: true }),
        ...(c.expires ? { expires: c.expires } : {}),
      });
    } catch {}
  }
}`;
  }

  /** 表达式放在临时文件里，避免命令行参数超长 */
  async execOnceFromFile(exprFile, timeoutMs = 60_000, opts = {}) {
    const jar = await this.cookies();
    const sig = jarSigOf(jar);
    const skip = !opts.forceInject && sig && this._injectedSig === sig;
    const inject = jar.length > 0 && !skip;
    const script = `
const fs = await import("node:fs/promises");
const SPACE = ${JSON.stringify(this.spaceName)};
const EXPR_PATH = ${JSON.stringify(exprFile)};
const JAR = ${JSON.stringify(jar)};
const INJECT = ${inject ? "true" : "false"};
const EXPR = await fs.readFile(EXPR_PATH, "utf8");
const entry = (await listTaskSpaces()).find((s) => s.name === SPACE);
const task = entry ? await taskSpace(entry.id) : await taskSpace(SPACE);
let page = (await task.pages())[0];
if (!page) page = await task.newPage();
${this.egoInjectBlock(jar, inject)}
const EVAL_TO = ${Math.min(600_000, Math.max(15_000, timeoutMs - 30_000))};
try { await page.setDefaultTimeout(EVAL_TO); } catch {}
const value = await page.evaluate(EXPR);
console.log("__FS__" + JSON.stringify(value === undefined ? null : value));
`;
    const value = await this.execRaw(script, timeoutMs);
    if (inject && sig) this._injectedSig = sig;
    if (skip && value && typeof value === "object" && value.status === 401) {
      this._injectedSig = null;
      return this.execOnceFromFile(exprFile, timeoutMs, { ...opts, forceInject: true });
    }
    return value;
  }

  async execOnce(expr, timeoutMs = 60_000, opts = {}) {
    const jar = opts.clear ? [] : await this.cookies();
    const sig = opts.clear ? "" : jarSigOf(jar);
    // 同一份 jar 已经在浏览器的 taskSpace 上下文里：跳过 delete+set 那 6~14 次 CDP 往返
    const skip = !opts.clear && !opts.forceInject && sig && this._injectedSig === sig;
    const inject = Boolean(opts.clear) || (jar.length > 0 && !skip);
    const script = `
const SPACE = ${JSON.stringify(this.spaceName)};
const EXPR = ${JSON.stringify(expr)};
const JAR = ${JSON.stringify(jar)};
const INJECT = ${inject ? "true" : "false"};
const entry = (await listTaskSpaces()).find((s) => s.name === SPACE);
const task = entry ? await taskSpace(entry.id) : await taskSpace(SPACE);
let page = (await task.pages())[0];
if (!page) page = await task.newPage();
${this.egoInjectBlock(jar, inject)}
const EVAL_TO = ${Math.min(600_000, Math.max(15_000, timeoutMs - 30_000))};
try { await page.setDefaultTimeout(EVAL_TO); } catch {}
const value = await page.evaluate(EXPR);
console.log("__FS__" + JSON.stringify(value === undefined ? null : value));
`;
    const value = await this.execRaw(script, timeoutMs);
    if (inject && sig) this._injectedSig = sig;
    // 跳过注入却拿到 401：浏览器里的 cookie 已被换掉/过期，重灌一次再试（只重试一次）
    if (skip && value && typeof value === "object" && value.status === 401) {
      this._injectedSig = null;
      return this.execOnce(expr, timeoutMs, { ...opts, forceInject: true });
    }
    return value;
  }

  async solveChallenge({ timeoutMs = 150_000 } = {}) {
    if (!this.cfg.challengePage) throw new Error(`${this.cfg.id} 无独立验证页，请在浏览器内完成验证后重新同步`);
    const script = `
const SPACE = ${JSON.stringify(this.spaceName)};
const entry = (await listTaskSpaces()).find((s) => s.name === SPACE);
const task = entry ? await taskSpace(entry.id) : await taskSpace(SPACE);
let page = (await task.pages())[0] || (await task.newPage());
await page.goto(${JSON.stringify(this.cfg.challengePage)}, { timeout: 45000 });
const deadline = Date.now() + ${timeoutMs};
let ok = false;
while (Date.now() < deadline) {
  const v = await page.evaluate("(() => { const m = document.getElementById('h3c-msg'); return { ok: m ? m.className.includes('ok') : false }; })()");
  if (v && v.ok) { ok = true; break; }
  await page.waitForTimeout(500);
}
await page.goto(${JSON.stringify(this.cfg.videoPage)}, { timeout: 45000 });
console.log("__FS__" + JSON.stringify({ ok }));
`;
    const out = await this.execRaw(script, timeoutMs + 60_000);
    return Boolean(out?.ok);
  }
}

async function downloadTo(url, out, timeoutMs = 600_000) {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new UpstreamError(`下载失败 ${res.status}`, { status: res.status });
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = `${out}.part`;
  await fs.writeFile(tmp, buf);
  await fs.rename(tmp, out);
  return buf.length;
}

const lanes = new Map();

export function laneFor(account) {
  const backend = account.backend || process.env.LANE || "chrome";
  const key = `${account.provider || "paba"}:${account.id}:${backend}`;
  const cur = lanes.get(key);
  if (cur) {
    cur.account = account;
    return cur;
  }
  const lane = backend === "ego" ? new EgoLane(account) : new ChromeLane(account);
  lanes.set(key, lane);
  return lane;
}

export async function closeLanes() {
  for (const [, lane] of lanes) {
    try {
      await lane.page?.close();
    } catch {}
  }
  lanes.clear();
}

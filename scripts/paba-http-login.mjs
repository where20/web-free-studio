/**
 * paba 纯 HTTP 登录引导（一次性/按需执行，不常驻浏览器）
 *
 * 链路：
 *   ① 起 headless Chrome 打开 paba → 等 Turnstile 自动通过（拿 h3hc_* 验证态）
 *   ② 用这份验证态纯 HTTP POST /auth/account/login → 拿 h3v/h3s 登录态
 *   ③ 合并 cookie 落盘到 data/accounts/<id>.cookies.json（可带走、可换机器）
 *   ④ 纯 HTTP 复核 /v1/videos 必须 200
 *
 * 用法（密码不要写进对话/命令行历史以外的地方）：
 *   PABA_EMAIL=you@x.com PABA_PASS='******' node scripts/paba-http-login.mjs --account main
 *
 * 说明：
 *   - 只在「抓验证态」这一步用到浏览器（几秒），之后全部走 fetch
 *   - 换机器把 cookies.json 拷过去即可用；失效时重跑本脚本
 */
import fs from "node:fs/promises";
import path from "node:path";
import { getBrowser } from "../server/src/chrome.mjs";
import { Page } from "../server/src/cdp.mjs";
import { DATA_DIR } from "../server/src/config.mjs";

const arg = (name, fallback = "") => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};

const accountId = arg("account", "");
const email = process.env.PABA_EMAIL || arg("email", "");
const password = process.env.PABA_PASS || "";
const ORIGIN = "https://www.paba.tv";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

if (!accountId) fail("缺少 --account <账号id>");
if (!email || !password) fail("缺少 PABA_EMAIL / PABA_PASS 环境变量");

function fail(msg) {
  console.error(`✖ ${msg}`);
  process.exit(1);
}

/** 起浏览器拿到 h3hc_* 验证态，然后立刻关掉 */
async function grabVerificationCookies() {
  const browser = getBrowser("_login", { headless: process.env.HEADED === "1" ? false : true });
  let page = null;
  try {
    await browser.launch();
    page = await Page.open(browser.port, `${ORIGIN}/#video`);
    // 有头模式给人留足操作时间；无头只能等自动放行
    const waitMs = process.env.HEADED === "1" ? 180_000 : 45_000;
    const deadline = Date.now() + waitMs;
    if (process.env.HEADED === "1") {
      console.log("  ⚠ 窗口已打开：请在 Chrome 里把「确认你是真人」过掉（必要时登录一下），脚本会自动接着跑");
    }
    let passed = false;
    while (Date.now() < deadline) {
      await sleep(2500);
      let st;
      try {
        const snap = await page.evaluate(
          `(async () => { const r = await fetch("/auth/me", { credentials: "include" }); return r.status; })()`,
        );
        st = snap?.result?.value ?? snap?.value;
      } catch (e) {
        throw new Error(`浏览器窗口已关闭或崩溃（${String(e.message).slice(0, 40)}）—— 请保持窗口开着直到出现「全链路通过」`);
      }
      process.stdout.write(`  等待验证态… HTTP ${st}\n`);
      if (st === 200) { passed = true; break; }
    }
    if (!passed) throw new Error(`等满 ${Math.round(waitMs / 1000)}s 仍未过验证`);
    await page.send("Network.enable");
    const res = await page.send("Network.getAllCookies");
    return (res.cookies || [])
      .filter((c) => /paba\.tv$/.test(c.domain))
      .map((c) => ({
        name: c.name,
        value: c.value,
        path: c.path || "/",
        domain: c.domain,
        httpOnly: c.httpOnly,
        secure: c.secure,
        expires: c.expires > 0 ? Math.floor(c.expires) : undefined,
      }));
  } finally {
    await browser.stop().catch(() => {});
    if (page) await page.close?.().catch(() => {});
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const jarToHeader = (jar) => jar.map((c) => `${c.name}=${c.value}`).join("; ");

const headers = (jar) => ({
  "user-agent": UA,
  accept: "application/json, text/plain, */*",
  origin: ORIGIN,
  referer: `${ORIGIN}/`,
  cookie: jarToHeader(jar),
});

/** 解析 Set-Cookie：名字+值+有效期，域名统一 www.paba.tv */
function parseSetCookie(list) {
  const out = [];
  for (const raw of list || []) {
    const [pair, ...attrs] = raw.split(";");
    const idx = pair.indexOf("=");
    if (idx < 1) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    let expires;
    for (const a of attrs) {
      const m = a.trim().match(/^expires=(.+)$/i);
      if (m) {
        const t = Date.parse(m[1]);
        if (Number.isFinite(t)) expires = Math.floor(t / 1000);
      }
    }
    out.push({ name, value, path: "/", domain: "www.paba.tv", httpOnly: true, secure: true, expires });
  }
  return out;
}

console.log(`▶ ① 起浏览器抓验证态（h3hc_*）`);
const verifyJar = await grabVerificationCookies();
const h3hc = verifyJar.filter((c) => /^h3hc_/.test(c.name));
if (!h3hc.length) fail("没拿到 h3hc_* 验证态，可能被风控拦了；换个时间或用 HEADED=1 重试");
console.log(`  ✓ 验证态 ${h3hc.length} 个：${h3hc.map((c) => c.name).join(",")}`);

console.log(`▶ ② 纯 HTTP 登录（不带浏览器）`);
const loginRes = await fetch(`${ORIGIN}/auth/account/login`, {
  method: "POST",
  headers: { ...headers(verifyJar), "content-type": "application/json" },
  body: JSON.stringify({ email, password }),
  signal: AbortSignal.timeout(20_000),
});
const loginBody = await loginRes.json().catch(() => ({}));
if (!loginRes.ok || loginBody?.ok === false) {
  fail(`登录失败 HTTP ${loginRes.status}：${loginBody?.error?.message || loginBody?.error || "未知"}`);
}
const loginCookies = parseSetCookie(loginRes.headers.getSetCookie?.() || []);
console.log(`  ✓ 登录成功，Set-Cookie ${loginCookies.length} 个：${loginCookies.map((c) => c.name).join(",")}`);

console.log(`▶ ③ 合并 cookie 并落盘`);
const merged = [...verifyJar.filter((c) => !loginCookies.some((n) => n.name === c.name)), ...loginCookies];
const dir = path.join(DATA_DIR, "accounts");
await fs.mkdir(dir, { recursive: true });
const file = path.join(dir, `${accountId}.cookies.json`);
await fs.writeFile(file, JSON.stringify(merged, null, 1));
console.log(`  ✓ ${file}（${merged.length} 个）`);

console.log(`▶ ④ 纯 HTTP 复核业务接口`);
const jarForCall = merged.map((c) => ({ name: c.name, value: c.value }));
const meRes = await fetch(`${ORIGIN}/auth/me`, { headers: headers(jarForCall), signal: AbortSignal.timeout(15_000) });
const meBody = await meRes.json().catch(() => ({}));
console.log(`  /auth/me → ${meRes.status} ok=${meBody?.ok} uid=${meBody?.user_id || "-"}`);
const listRes = await fetch(`${ORIGIN}/v1/videos?limit=3`, { headers: headers(jarForCall), signal: AbortSignal.timeout(15_000) });
const listBody = await listRes.text();
console.log(`  /v1/videos → ${listRes.status} ${listBody.slice(0, 120)}`);

if (listRes.status === 200 && meBody?.ok === true) {
  console.log(`\n✅ 全链路通过：这个账号现在可以纯 HTTP 使用，cookie 文件可直接拷到别的机器`);
  process.exit(0);
}
fail(`复核未通过（me=${meRes.status}/${meBody?.ok} list=${listRes.status}），cookie 可能不完整`);

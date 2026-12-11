/**
 * Veda 产物下载（mirrorVeda）单测（node:test，零依赖）。
 * 跑法：node --test test/
 *
 * 覆盖 2026-12-11 修掉的真实事故（j_01M9FK7KHS1Y1D7QZ57R0CSSY1）：
 *   1. 上游对无 Range 请求回 200 且**不带 content-range** → 旧实现 total 一直是 0，
 *      循环永远不 break，紧接着按 EOF 偏移续请求 → 416 → 每次同步都判失败（刷到 32 次）。
 *   2. 旧实现直接 appendFile 到成品文件、且不读已有大小 → 每次重试多追加一整份，
 *      1.7MB 的片子被堆成 8.5MB / 47.8MB 的坏文件。
 *   3. 无 416 恢复分支 → 一旦分片超过远端长度就永久卡死。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const { mirrorVeda } = await import("../server/src/providers/veda.mjs");

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "veda-mirror-"));

/** 造一段可识别的假片（> 1024B，尾字节可校验） */
function fakeVideo(n = 200_000) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = i & 0xff;
  return b;
}

/**
 * 起一个模拟上游：支持三种行为
 *  - mode "no-range"：忽略 Range，总是 200 全量且不带 content-range（真实上游行为）
 *  - mode "range"   ：支持 206 续传，从 Range 起点返回剩余部分
 *  - 任何模式下 起点 >= total 都回 416（与真实上游一致）
 */
async function startServer(body, mode = "no-range") {
  const state = { hits: [] };
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    state.hits.push(range || "-");
    const m = /^bytes=(\d+)-$/.exec(range || "");
    const start = m ? Number(m[1]) : 0;
    if (start >= body.length) {
      res.writeHead(416, { "content-range": `bytes */${body.length}` });
      res.end();
      return;
    }
    if (mode === "range" && m) {
      const chunk = body.subarray(start);
      res.writeHead(206, {
        "content-length": chunk.length,
        "content-range": `bytes ${start}-${body.length - 1}/${body.length}`,
      });
      res.end(chunk);
      return;
    }
    // no-range：永远全量 200，且不带 content-range（这正是坑的来源）
    res.writeHead(200, { "content-length": body.length });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return { server, state, url: `http://127.0.0.1:${port}/video` };
}

after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

test("200 全量且无 content-range 时也能正常收工（不再死循环到 416）", async () => {
  const body = fakeVideo();
  const { server, state, url } = await startServer(body, "no-range");
  try {
    const out = await mirrorVeda("j_test_norange", url, null, { dirBase: tmp });
    assert.equal(out.bytes, body.length);
    const got = await fs.readFile(out.file);
    assert.equal(got.length, body.length);
    assert.deepEqual(got, body, "落盘内容必须与上游一致");
    assert.deepEqual(state.hits, ["-"], "完整下载只应请求一次，不该再发 EOF 续传");
  } finally {
    server.close();
  }
});

test("200 重同步不会把文件追加成双份（幂等）", async () => {
  const body = fakeVideo();
  const { server, url } = await startServer(body, "no-range");
  try {
    const a = await mirrorVeda("j_test_idem", url, null, { dirBase: tmp });
    const b = await mirrorVeda("j_test_idem", url, null, { dirBase: tmp });
    assert.equal(a.bytes, body.length);
    assert.equal(b.bytes, body.length, "第二次同步后大小必须不变");
  } finally {
    server.close();
  }
});

test("支持 206 续传时按 content-range 收尾，且字节完全一致", async () => {
  const body = fakeVideo(300_000);
  const { server, url } = await startServer(body, "range");
  try {
    const out = await mirrorVeda("j_test_range", url, null, { dirBase: tmp });
    assert.equal(out.bytes, body.length);
    assert.deepEqual(await fs.readFile(out.file), body);
  } finally {
    server.close();
  }
});

test("残留分片已等于远端长度（只剩 416）→ 直接收工并落成品", async () => {
  const body = fakeVideo();
  const { server, url } = await startServer(body, "range");
  try {
    // 先手动铺一个已完整的分片，模拟「上次下完了但没来得及改名」
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(tmp, day);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "veda-j_test_partdone.mp4.part"), body);

    const out = await mirrorVeda("j_test_partdone", url, null, { dirBase: tmp });
    assert.equal(out.bytes, body.length);
    assert.deepEqual(await fs.readFile(out.file), body);
  } finally {
    server.close();
  }
});

test("分片比远端还大（旧版膨胀残留）→ 丢弃重下，不留坏文件", async () => {
  const body = fakeVideo();
  const { server, url } = await startServer(body, "range");
  try {
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(tmp, day);
    await fs.mkdir(dir, { recursive: true });
    // 模拟被追加了 3 份的膨胀残留
    const bloat = Buffer.concat([body, body, body]);
    await fs.writeFile(path.join(dir, "veda-j_test_bloat.mp4"), bloat);

    const out = await mirrorVeda("j_test_bloat", url, null, { dirBase: tmp });
    assert.equal(out.bytes, body.length, "膨胀残留必须被正确尺寸覆盖");
    assert.deepEqual(await fs.readFile(out.file), body);
  } finally {
    server.close();
  }
});

test("上游 404 直接抛错，不空刷重试", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/video`;
  try {
    await assert.rejects(
      () => mirrorVeda("j_test_404", url, null, { dirBase: tmp }),
      /产物下载失败 404/,
    );
  } finally {
    server.close();
  }
});

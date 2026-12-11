#!/usr/bin/env node
/**
 * 修复「上游已出片、本地却没资产」的 Veda 任务。
 *
 * 用法：
 *   node scripts/veda-repair-asset.mjs               # 自动扫描：所有 done 但无 asset 的 veda 任务
 *   node scripts/veda-repair-asset.mjs j_xxx j_yyy  # 只修指定 job id
 *   node scripts/veda-repair-asset.mjs --dry         # 只看会做什么，不落盘
 *
 * 背景（2026-12-11 事故 j_01M9FK7KHS1Y1D7QZ57R0CSSY1）：
 *   mirrorVeda 旧实现遇到「200 且无 content-range」时 total 恒为 0 → 永不收敛 →
 *   立刻按 EOF 偏移续请求 → 上游回 416 → 判失败；又因为直接 appendFile 且不读已有大小，
 *   每次同步都追加一整份，1.7MB 的片子被堆成 8.5MB / 47.8MB 的坏文件，attempts 刷到 32。
 *   代码已在 veda.mjs 修好（.part 原子落盘 + 200 收尾 + 416 恢复），本脚本负责修数据：
 *   ① 重新拉一份干净成品 ② 清掉各日期目录下的膨胀残留 ③ 把 asset/assetAttempts 写回任务库。
 *
 * ⚠️ 必须在服务停止时跑（db.json 单实例写，热改会被运行中的 server 覆盖）。
 */
import fs from "node:fs/promises";
import path from "node:path";
import * as store from "../server/src/store.mjs";
import { mirrorVeda, pickVideoUrl, vedaJob } from "../server/src/providers/veda.mjs";
import { ASSET_DIR } from "../server/src/config.mjs";

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const only = args.filter((a) => !a.startsWith("--"));


/** 清掉同 jobId 在所有日期目录下的膨胀残留（只删该 job 自己命名的文件） */
async function sweep(jobId, keep) {
  const out = [];
  const days = await fs.readdir(ASSET_DIR).catch(() => []);
  for (const day of days) {
    for (const name of [`veda-${jobId}.mp4`, `veda-${jobId}.mp4.part`]) {
      const p = path.join(ASSET_DIR, day, name);
      if (keep && path.resolve(p) === path.resolve(keep)) continue;
      try {
        const st = await fs.stat(p);
        if (!dry) await fs.rm(p, { force: true });
        out.push(`${p} (${st.size}B)`);
      } catch {
        /* 不存在 */
      }
    }
  }
  return out;
}

const tasks = (await store.listTasks({ provider: "veda", limit: 500 })).filter((t) =>
  only.length ? only.includes(t.upstreamId) : t.status === "done" && !t.asset?.video,
);

if (!tasks.length) {
  console.log("没有需要修复的 veda 任务。");
  process.exit(0);
}

console.log(`待修复 ${tasks.length} 条${dry ? "（dry-run，不落盘）" : ""}\n`);

let ok = 0;
let bad = 0;
for (const t of tasks) {
  const id = t.upstreamId;
  process.stdout.write(`▶ ${id}\n`);
  try {
    const job = await vedaJob(id);
    if (job.status !== "done") throw new Error(`上游状态 ${job.status}，跳过`);
    const url = pickVideoUrl(job);
    if (!url) throw new Error("上游没有产物地址（可能已回收）");

    if (dry) {
      console.log(`  · 上游产物可拉：${url}`);
      console.log(`  · 现有记录：attempts=${t.assetAttempts || 0} err=${t.assetError || "-"}`);
      continue;
    }

    const asset = await mirrorVeda(id, url);
    console.log(`  ✅ 下载完成 ${asset.bytes}B → ${asset.rel}`);

    const swept = await sweep(id, asset.file);
    for (const s of swept) console.log(`  🧹 清理残留 ${s}`);

    const row = await store.upsertTask({
      ...t,
      upstreamId: id,
      asset: { video: asset.file, bytes: asset.bytes, savedAt: Date.now() },
      assetAttempts: 0,
      assetError: null,
      assetSkipUntil: 0,
    });
    console.log(`  ✅ 记录已更新（asset.bytes=${row.asset.bytes}）`);
    ok++;
  } catch (e) {
    console.log(`  ❌ ${e.message}`);
    bad++;
  }
}

console.log(`\n完成：修复 ${ok}，失败 ${bad}`);
process.exit(bad ? 1 : 0);

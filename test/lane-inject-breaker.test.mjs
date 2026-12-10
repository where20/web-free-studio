import test from "node:test";
import assert from "node:assert/strict";
import { EgoLane, jarSigOf, batchExpr } from "../server/src/lane.mjs";

/** 只测通道机制：把浏览器替换成记录器，不碰真实 ego */
class FakeEgo extends EgoLane {
  constructor({ jar = [{ name: "h3v", value: "a" }], payload = { status: 200, json: { ok: true } } } = {}) {
    super({ id: "t1", provider: "paba", backend: "ego" });
    this.jar = jar;
    this.payload = payload;
    this.calls = [];
    this.resetCount = 0;
    this.failNext = 0;
  }

  async cookies() {
    return this.jar;
  }

  async resetPage() {
    this.resetCount += 1;
    return Promise.resolve();
  }

  async execRaw(script) {
    this.calls.push(script);
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("spawn failed");
    }
    return typeof this.payload === "function" ? this.payload() : this.payload;
  }

  /** 统计某段脚本里是否要求注入 cookie */
  injected(i) {
    return /const INJECT = true/.test(this.calls[i]);
  }
}

test("jarSigOf 与顺序无关，空罐为空串", () => {
  const a = jarSigOf([{ name: "h3v", value: "1" }, { name: "h3s", value: "2" }]);
  const b = jarSigOf([{ name: "h3s", value: "2" }, { name: "h3v", value: "1" }]);
  assert.equal(a, b);
  assert.notEqual(a, jarSigOf([{ name: "h3v", value: "1" }]));
  assert.equal(jarSigOf([]), "");
  assert.equal(jarSigOf(null), "");
});

test("batchExpr 把多个路径拼成一次调用", () => {
  const expr = batchExpr([{ path: "/auth/me" }, { path: "/v1/videos?limit=40" }]);
  assert.match(expr, /\/auth\/me/);
  assert.match(expr, /\/v1\/videos\?limit=40/);
  assert.match(expr, /const out = \[\];/);
  // 每个子请求各自带 AbortController 超时
  assert.equal((expr.match(/AbortController/g) || []).length, 2);
  assert.doesNotThrow(() => new Function(`return ${expr}`));
});

test("同一份 cookie 罐只注入一次", async () => {
  const lane = new FakeEgo();
  await lane.exec("1");
  await lane.exec("2");
  assert.equal(lane.calls.length, 2);
  assert.equal(lane.injected(0), true, "第一次应注入");
  assert.equal(lane.injected(1), false, "第二次应跳过注入");
});

test("cookie 罐变化后重新注入", async () => {
  const lane = new FakeEgo();
  await lane.exec("1");
  lane.jar = [{ name: "h3v", value: "changed" }];
  await lane.exec("2");
  assert.equal(lane.injected(1), true);
});

test("跳过注入却拿到 401：强制重灌一次并重试", async () => {
  let n = 0;
  const lane = new FakeEgo({
    payload: () => (++n === 1 ? { status: 200, json: {} } : { status: 401, json: {} }),
  });
  await lane.exec("1"); // 首次注入，200
  const out = await lane.exec("2"); // 想跳过注入，结果 401 → 重灌重试
  assert.equal(out.status, 401, "重试后仍是 401 就如实返回");
  assert.equal(lane.calls.length, 3, "401 触发一次额外调用");
  assert.equal(lane.injected(1), false, "第一次尝试跳过注入");
  assert.equal(lane.injected(2), true, "401 后强制重灌");
});

test("连续失败到阈值后进入冷却，不再 spawn", async () => {
  const lane = new FakeEgo();
  lane.failNext = 99;
  const codes = [];
  for (let i = 0; i < 5; i++) {
    try {
      await lane.exec("1");
    } catch (e) {
      codes.push(e.code);
    }
  }
  assert.deepEqual(codes.slice(0, 3), [undefined, undefined, "ego_cooldown"]);
  assert.equal(codes[3], "ego_cooldown", "冷却期内直接拒绝");
  assert.equal(codes[4], "ego_cooldown");
  assert.equal(lane.calls.length, 3, "冷却期内一次都不再 spawn");
  // 前两次失败各重建一次标签页，第三次直接冷却不再重建
  assert.equal(lane.resetCount, 2);
});

test("失败后成功一次会重置计数", async () => {
  const lane = new FakeEgo();
  lane.failNext = 2;
  await assert.rejects(() => lane.exec("1"));
  await assert.rejects(() => lane.exec("2"));
  assert.equal(lane._failStreak, 2, "两次失败，未到阈值");
  assert.equal(lane._cooldownUntil, 0, "未进冷却");
  await lane.exec("3");
  assert.equal(lane._failStreak, 0, "成功后计数归零");
});

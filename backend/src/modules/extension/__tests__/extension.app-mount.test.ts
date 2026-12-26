import request from "supertest";
import app from "../../../app";
import { HEARTBEAT_PATH } from "../../../types/heartbeat-contract";

// 第 1 輪審查 #7：直接對 app.ts 掛載的真實路由斷言，不要在測試裡自己
// 掛 router——舊測試就是這樣把「後端掛在 /api/sync、extension 打
// /api/extension/heartbeat」的錯位藏起來的。不帶 token 時
// extensionAuthMiddleware 在查 DB 之前就回 401，所以這些測試不需要 DB。
describe("extension app mounts (#7)", () => {
  it("POST /api/extension/heartbeat without a token returns 401, not 404", async () => {
    const response = await request(app).post(HEARTBEAT_PATH).send({
      channelName: "somechannel",
      timestamp: new Date().toISOString(),
      duration: 30,
    });

    expect(response.status).toBe(401);
  });

  it("POST /api/sync/heartbeat (removed alias) returns 404", async () => {
    // 第 6 輪審查 FW：/api/sync 舊掛載點已移除，前端全走 /api/extension
    const response = await request(app).post("/api/sync/heartbeat").send({
      channelName: "somechannel",
      timestamp: new Date().toISOString(),
      duration: 30,
    });

    expect(response.status).toBe(404);
  });

  it("POST /api/extension/auth-token without a cookie returns 401, not 404", async () => {
    const response = await request(app).post("/api/extension/auth-token").send({});

    expect(response.status).toBe(401);
  });

  it("POST /api/sync/auth-token (removed alias) returns 404", async () => {
    const response = await request(app).post("/api/sync/auth-token").send({});

    expect(response.status).toBe(404);
  });

  it("101 consecutive unauthenticated heartbeats are all 401, none 429", async () => {
    // 共用 apiLimiter 在測試環境是每 IP 每 15 分鐘 100 次；若 extension
    // 路由沒有跳過它，第 101 次就會是 429。全部 401 證明 skip 生效。
    //（router 層 IP limiter 是 1000 次，不會在這裡觸發。）
    for (let i = 0; i < 101; i++) {
      const response = await request(app).post(HEARTBEAT_PATH).send({
        channelName: "somechannel",
        timestamp: new Date().toISOString(),
        duration: 30,
      });
      expect(response.status).toBe(401);
    }
  });
});

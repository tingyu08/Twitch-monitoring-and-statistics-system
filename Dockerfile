# 多階段建置。舊單階段在 build 後 npm prune，prune 只在
# 後續層加刪除標記，devDependencies 的層仍留在映像內（註解誤稱縮小映像）。
# 改為 build stage 完成安裝/建置/prune，runtime stage 只複製 prune 後的
# /src 內容，dev 層不進正式映像。runtime 檔案系統與舊映像 prune 後相同
# （含 backend 原始碼與 prisma/migrations），不做 runtime 重裝 prod 相依，
# 避免 hoisting/prisma generate 產物位置的差異無法本機驗證（無 Docker，
# 以 CI docker-build 的 smoke 與離線 prisma 檢查為驗證點）。
# 注意：VPS 自建映像，build stage 層會留在 BuildKit 快取，映像變小不代表
# VPS 磁碟立刻釋放（deploy_entry 只做 docker image prune，不清 build cache）。
# base image 釘 tag+digest，CI 與 VPS 建置的
# 是同一份映像，不再各自 --pull 浮動的 node:22 可能拿到不同 digest。
# tag 與 digest 必須一起改：兩者並存時只有 digest 生效，只改 tag 不會
# 換版也不報錯（docker-build job 會比對映像內 node 版本與 tag 防假升級）。
# 更新由 Dependabot docker 生態每週提 PR（dependabot.yml 擋 node major，
# 只提 22.x；Node 22 維護到 2027-04-30，升 24 需人工評估），合併前
# 確認 PR 的 digest 有跟著 tag 一起變。重查 digest：
# docker buildx imagetools inspect node:22.24.0
# （2026-12-26 以 Docker Hub API 查證：node:22 與 22.24.0 同為此
# index digest，頂層值不在 images[] 內。）
FROM node:22.24.0@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63 AS base
LABEL "language"="nodejs"
LABEL "framework"="express"

WORKDIR /src

# 固定 Node 時區為 UTC。CMD 直接跑 node，繞過了
# package.json start 指令裡的 cross-env TZ=UTC，這裡不設就會吃容器預設時區。
# 注意：VPS docker-compose.yml 的 environment 會覆蓋這個 ENV，
# 部署前請確認那邊沒有把 TZ 設成別的值。
ENV TZ=UTC

RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

FROM base AS build

# 正式映像必須依 root lockfile 安裝。backend 沒有自己的
# package-lock.json，舊寫法只複製 backend/package*.json 後 npm install，
# 會在每次 build 重新解析 semver 範圍，正式環境版本不可重現。
# npm workspaces 的 lockfile 同時描述三個 workspace，缺少任一
# package.json 都會讓 npm ci 判定 lockfile 與 manifests 不一致。
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
COPY extension/package.json ./extension/

# 只安裝 backend workspace（含 root）；建置階段需要 devDependencies。
# NODE_ENV=production 不可設在 base/build，否則 npm ci 會略過 dev 相依。
RUN npm ci --workspace backend --include-workspace-root --loglevel=error

# 複製 backend 原始碼
COPY backend ./backend

# 建構 backend
RUN cd backend && npm run build

# 建構完成後移除 devDependencies，決定 runtime stage 要複製的相依樹。
# prune 必須限定 backend workspace：在 root 直接 prune 會依完整 lockfile
# 把 frontend 的 production dependencies（例如 next）也裝進正式映像。
RUN npm prune --omit=dev --workspace backend --include-workspace-root --loglevel=error

FROM base AS runtime

# node_modules 獨立一層：lock 與 schema 不變時 BuildKit 可重用此層，
# 後端原始碼變更只重寫 backend 層。schema-engine 由 @prisma/engines
# postinstall 下載到 node_modules/@prisma/engines/ 內（failSilent，
# 下載失敗 build 不會紅），隨此層進映像，不需複製 /root/.cache；
# 引擎是否真的在映像內且離線可用，由 CI docker-build 的
# prisma migrate diff --from-empty 步驟（--network none）驗證。
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/package.json /src/package-lock.json ./
COPY --from=build /src/frontend ./frontend
COPY --from=build /src/extension ./extension
COPY --from=build /src/backend ./backend

# 映像固定 PORT=8080（程式預設 4000）。deploy_entry.sh 在容器內讀
# PORT 做健康檢查，會跟著 compose 覆蓋值走；compose 的 ports 對應與
# 反向代理不會，改 PORT 時須一起改。EXPOSE 僅文件性質。
ENV PORT=8080
# 正式映像固定 production，避免 compose 未設時 secure cookie/trust
# proxy/env 必填檢查被跳過（compose 仍可覆蓋）。
ENV NODE_ENV=production
EXPOSE 8080

# 非 root 執行定案：預設 node（uid 1000）。VPS volume 須先依
# deploy/vps/README.md「容器非 root」把 /data 遞迴 chown 1000:1000，
# 否則啟動試寫檢查失敗、容器退出、部署自動回滾（不靜默降級）。
# 緊急退回：compose build.args 設 RUNTIME_USER: root 重建，或
# user: "0:0"（回滾舊映像本身是 root，不受影響）。
# 程式碼刻意不 COPY --chown，留 root 擁有，執行身分才改不了；
# 只有可寫目錄歸 node。volume 掛載會蓋掉映像內 /data 的擁有者，
# 故 VPS 上那份必須親手 chown，映像內設定救不了它。
RUN mkdir -p exports tmp /data && chown node:node exports tmp /data
ARG RUNTIME_USER=node
USER ${RUNTIME_USER}

# 啟動（使用記憶體優化參數）
CMD ["node", "--expose-gc", "--max-old-space-size=460", "backend/dist/server.js"]

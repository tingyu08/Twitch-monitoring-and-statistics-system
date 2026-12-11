FROM node:22
LABEL "language"="nodejs"
LABEL "framework"="express"

WORKDIR /src

# 第 2 輪審查 L3：固定 Node 時區為 UTC。CMD 直接跑 node，繞過了
# package.json start 指令裡的 cross-env TZ=UTC，這裡不設就會吃容器預設時區。
# 注意：VPS docker-compose.yml 的 environment 會覆蓋這個 ENV，
# 部署前請確認那邊沒有把 TZ 設成別的值。
ENV TZ=UTC

RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

# 第 6 輪審查 BB：正式映像必須依 root lockfile 安裝。backend 沒有自己的
# package-lock.json，舊寫法只複製 backend/package*.json 後 npm install，
# 會在每次 build 重新解析 semver 範圍，正式環境版本不可重現。
# npm workspaces 的 lockfile 同時描述三個 workspace，缺少任一
# package.json 都會讓 npm ci 判定 lockfile 與 manifests 不一致。
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
COPY extension/package.json ./extension/

# 只安裝 backend workspace（含 root）；建置階段需要 devDependencies。
RUN npm ci --workspace backend --include-workspace-root --loglevel=error

# 複製 backend 原始碼
COPY backend ./backend

# 建構 backend
RUN cd backend && npm run build

# 建構完成後移除 devDependencies，縮小正式映像。
# prune 必須限定 backend workspace：在 root 直接 prune 會依完整 lockfile
# 把 frontend 的 production dependencies（例如 next）也裝進正式映像。
RUN npm prune --omit=dev --workspace backend --include-workspace-root --loglevel=error

# 第 6 輪審查 BF：deploy 健康檢查寫死 8080，程式預設 PORT=4000；
# 映像內固定 8080，VPS compose 仍可覆蓋。
ENV PORT=8080
# 正式映像固定 production，避免 compose 未設時 secure cookie/trust
# proxy/env 必填檢查被跳過（compose 仍可覆蓋）。
ENV NODE_ENV=production
EXPOSE 8080

# 啟動（使用記憶體優化參數）
CMD ["node", "--expose-gc", "--max-old-space-size=460", "backend/dist/server.js"]

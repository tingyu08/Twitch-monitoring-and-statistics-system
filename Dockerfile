FROM node:22
LABEL "language"="nodejs"
LABEL "framework"="express"

WORKDIR /src

# 第 2 輪審查 L3：固定 Node 時區為 UTC。CMD 直接跑 node，繞過了
# package.json start 指令裡的 cross-env TZ=UTC，這裡不設就會吃容器預設時區。
# 注意：Zeabur 後台的環境變數與 VPS docker-compose.yml 的 environment 都會
# 覆蓋這個 ENV，部署前請確認那兩處沒有把 TZ 設成別的值。
ENV TZ=UTC

RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

# 複製 backend package.json（利用 Docker layer cache）
COPY backend/package*.json ./backend/

# 安裝 backend 依賴（建置階段需要 devDependencies 的型別套件）
RUN cd backend && npm install --include=dev --loglevel=error

# 複製 backend 原始碼
COPY backend ./backend

# 建構 backend
RUN cd backend && npm run build

# 建構完成後移除 devDependencies，縮小正式映像
RUN cd backend && npm prune --omit=dev

EXPOSE 8080

# 啟動（使用記憶體優化參數）
CMD ["node", "--expose-gc", "--max-old-space-size=460", "backend/dist/server.js"]

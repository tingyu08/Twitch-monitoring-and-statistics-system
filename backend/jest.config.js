module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/src"],
  testMatch: ["**/__tests__/**/*.ts", "**/?(*.)+(spec|test).ts"],
  setupFilesAfterEnv: ["<rootDir>/src/setupTests.ts"],
  transform: {
    "^.+\\.(ts|tsx)$": "babel-jest",
    "^.+\\.(js|jsx|mjs)$": "babel-jest",
  },
  // 只提供 ESM 的套件必須列在這裡轉譯：jest 要 Node 24.9 以上才能直接
  // require，CI 跟正式環境同用 Node 22，漏列時本機新版 Node 仍會通過。
  // fontkit 起的六個是 pdfkit 的相依，載入 app 的測試都會經過。
  transformIgnorePatterns: [
    "node_modules/(?!(@twurple|@d-fischer|axios|uuid|p-limit|p-locate|yocto-queue|fetch-blob|node-fetch|data-uri-to-buffer|formdata-polyfill|nanoid|fontkit|linebreak|brotli|dfa|unicode-properties|unicode-trie)/)",
  ],
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/src/$1",
  },
  testPathIgnorePatterns: ["/node_modules/", "setup.ts"],
  collectCoverageFrom: [
    "src/**/*.ts",
    "!src/**/*.d.ts",
    "!src/**/__tests__/**",
    "!src/scripts/**",
    "!src/types/**",
  ],
};

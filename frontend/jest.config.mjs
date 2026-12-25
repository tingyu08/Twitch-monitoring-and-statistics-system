const jestConfig = {
  testEnvironment: "jsdom",
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json"],
  transform: {
    "^.+\\.(t|j)sx?$": [
      "ts-jest",
      {
        tsconfig: {
          jsx: "react-jsx",
          esModuleInterop: true,
          allowSyntheticDefaultImports: true,
        },
      },
    ],
  },
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/src/$1",
    "\\.(css|less|scss|sass)$": "<rootDir>/src/__mocks__/styleMock.js",
  },
  setupFilesAfterEnv: ["<rootDir>/jest.setup.ts"],
  testMatch: ["**/__tests__/**/*.(test|spec).(ts|tsx)"],
  // 第 6 輪審查 UJ：只算 src 原始碼，排除測試/mock/型別宣告，否則覆蓋率灌水。
  // coverageThreshold 門檻（ratchet，只升不降）見下方，CI Test 以 --coverage 執行。
  collectCoverageFrom: [
    "src/**/*.{ts,tsx}",
    "!src/**/*.d.ts",
    "!src/**/__tests__/**",
    "!src/**/__mocks__/**",
  ],
  // 第 6 輪審查 UJ：ratchet 門檻，只升不降。2026-12-25 本機實測
  // statements 79.3 / branches 76.36 / functions 76.6 / lines 80.01，
  // 門檻 = 無條件捨去後 statements/functions/lines 減 2、branches 減 3。
  // 覆蓋率提升後請同步調高，不要為了讓 CI 變綠調低。
  coverageThreshold: {
    global: { statements: 77, branches: 73, functions: 74, lines: 78 },
  },
};

export default jestConfig;

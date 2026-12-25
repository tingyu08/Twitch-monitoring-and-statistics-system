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
  // 第 6 輪審查 UJ/XO：ratchet 門檻，只升不降。2026-12-25 XO 批次
  // 依 XL 合併後本機實測調升（基底 0174e9c0）：statements 84.05 /
  // branches 81.43 / functions 80.32 / lines 85.02，
  // 門檻 = 無條件捨去後 statements/functions/lines 減 2、branches 減 3
  // （與 backend/extension 同一公式；一次跳 4-5 點是補回先前欠調，
  // 不分段，否則續容許同等幅度的無聲退步）。
  // 覆蓋率提升後請同步調高，不要為了讓 CI 變綠調低。
  coverageThreshold: {
    global: { statements: 82, branches: 78, functions: 78, lines: 83 },
  },
};

export default jestConfig;

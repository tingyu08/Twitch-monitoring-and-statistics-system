const { pathToFileURL } = require("node:url");

module.exports = {
  presets: [["@babel/preset-env", { targets: { node: "current" } }], "@babel/preset-typescript"],
  plugins: [
    function () {
      return {
        visitor: {
          // 轉成 CommonJS 後 import.meta 是語法錯誤，整個換成物件。url 必須保留：
          // unicode-properties 載入時就用它找資料檔，缺了 pdfkit 會載入失敗。
          // 在轉譯時寫成字面值，輸出為 CommonJS 或 ESM 都成立。
          MetaProperty(path, state) {
            const url = JSON.stringify(pathToFileURL(state.filename).href);
            path.replaceWithSourceString(
              `({ url: ${url}, env: { TWURPLE_MOCK_API_PORT: process.env.TWURPLE_MOCK_API_PORT } })`
            );
          },
        },
      };
    },
  ],
};

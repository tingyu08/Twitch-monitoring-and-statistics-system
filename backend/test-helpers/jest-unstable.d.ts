/**
 * @types/jest 未宣告 ESM 用的 unstable_mockModule，
 * 集中在此補上，避免各測試檔 `(jest as any).unstable_mockModule`。
 */
declare namespace jest {
  function unstable_mockModule(moduleName: string, moduleFactory: () => unknown): typeof jest;
}

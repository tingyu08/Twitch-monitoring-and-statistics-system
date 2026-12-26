import {
  getRecordField,
  getSingleStringValue,
  getStringField,
  getStringWithDefault,
} from "../request-values";

describe("request-values", () => {
  describe("getSingleStringValue", () => {
    it("returns the value when input is a string", () => {
      expect(getSingleStringValue("hello")).toBe("hello");
    });

    it("returns the first value when input is a string array", () => {
      expect(getSingleStringValue(["first", "second"])).toBe("first");
    });

    it("returns undefined when first array value is not a string", () => {
      expect(getSingleStringValue([123, "second"])).toBeUndefined();
    });

    it("returns undefined for non-string non-array input", () => {
      expect(getSingleStringValue(123)).toBeUndefined();
      expect(getSingleStringValue({ foo: "bar" })).toBeUndefined();
      expect(getSingleStringValue(undefined)).toBeUndefined();
      expect(getSingleStringValue(null)).toBeUndefined();
    });
  });

  describe("getStringWithDefault", () => {
    it("returns the parsed string value when present", () => {
      expect(getStringWithDefault("value", "fallback")).toBe("value");
      expect(getStringWithDefault(["value"], "fallback")).toBe("value");
    });

    it("returns fallback when parsed value is undefined", () => {
      expect(getStringWithDefault([123], "fallback")).toBe("fallback");
      expect(getStringWithDefault(undefined, "fallback")).toBe("fallback");
    });
  });

  describe("getRecordField / getStringField", () => {
    it("returns the raw field value, including non-strings (presence checks)", () => {
      expect(getRecordField({ state: "abc" }, "state")).toBe("abc");
      expect(getRecordField({ state: 123 }, "state")).toBe(123);
      expect(getRecordField({ state: null }, "state")).toBeNull();
    });

    it("returns undefined for missing keys and non-object input", () => {
      expect(getRecordField({ other: 1 }, "state")).toBeUndefined();
      expect(getRecordField(null, "state")).toBeUndefined();
      expect(getRecordField(undefined, "state")).toBeUndefined();
      expect(getRecordField("state", "state")).toBeUndefined();
      expect(getRecordField(123, "state")).toBeUndefined();
    });

    it("getStringField only returns string values", () => {
      expect(getStringField({ state: "abc" }, "state")).toBe("abc");
      expect(getStringField({ state: 123 }, "state")).toBeUndefined();
      expect(getStringField({ state: null }, "state")).toBeUndefined();
      expect(getStringField(null, "state")).toBeUndefined();
      expect(getStringField({}, "state")).toBeUndefined();
    });
  });
});

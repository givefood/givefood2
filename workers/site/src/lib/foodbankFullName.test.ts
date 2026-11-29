import { describe, expect, it } from "vitest";
import { foodbankFullName } from "./foodbankFullName";

describe("foodbankFullName (github #96)", () => {
  it("appends Foodbank to an ordinary name", () => {
    expect(foodbankFullName("Camden")).toBe("Camden Foodbank");
  });

  it("leaves a name on the DONT_APPEND_FOOD_BANK list alone", () => {
    expect(foodbankFullName("Salvation Army")).toBe("Salvation Army");
    expect(foodbankFullName("New Hope Food Bank")).toBe("New Hope Food Bank");
  });

  // A LEFT JOIN's missing food bank: null, never "null Foodbank".
  it("keeps a missing name null", () => {
    expect(foodbankFullName(null)).toBeNull();
    expect(foodbankFullName(undefined)).toBeNull();
  });
});

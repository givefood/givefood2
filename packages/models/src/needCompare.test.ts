import { describe, expect, it } from "vitest";
import { isSameItem, newItems } from "./needCompare";

describe("isSameItem", () => {
  it.each([
    ["Jam / Spreads", "Jam and Spreads"],
    ["Canned Potatoes", "Tins of Potatoes"],
    ["UHT Milk", "Long-Life Milk"],
    ["Longlife Juice", "Long Life Juice"],
    ["Toothbrushes", "toothbrush"],
    ["Tea (Small Packs)", "Tea"],
    ["Shampoo 250ml", "shampoo 250ml"],
    ["(Any)", "(any)"],
  ])("matches %s with %s", (a, b) => {
    expect(isSameItem(a, b)).toBe(true);
    expect(isSameItem(b, a)).toBe(true);
  });

  it.each([
    ["Tinned Meat", "Tinned Fruit"],
    ["Rice", "Rice Pudding"],
    ["Pasta", "Pasta Sauce"],
    // Nothing left to compare once the ignored words go.
    ["(Any)", "(Other)"],
  ])("does not match %s with %s", (a, b) => {
    expect(isSameItem(a, b)).toBe(false);
  });
});

describe("newItems", () => {
  it("returns the unmatched items in list order", () => {
    expect(newItems(["Soap", "Tins of Soup", "Coffee"], ["Tinned Soup", "Tea"])).toEqual(["Soap", "Coffee"]);
  });

  it("returns nothing for a reordered list", () => {
    expect(newItems(["Tea", "Coffee"], ["Coffee", "Tea"])).toEqual([]);
  });
});

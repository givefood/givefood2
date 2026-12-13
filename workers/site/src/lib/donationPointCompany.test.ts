import { describe, expect, it } from "vitest";
import { companyFromName } from "./donationPointCompany";

describe("companyFromName", () => {
  it.each([
    ["Tesco Express Ilchester Road", "Tesco"],
    ["Lidl St Paul's Cray", "Lidl"],
    ["Co-op Grasmere", "Co-op"],
    ["Coop Axbridge", "Co-op"],
    ["One Stop Torrisholme Morecambe", "One Stop"],
    ["Onestop Locking Road", "One Stop"],
    ["Best-one Minehead", "Best-One"],
    ["Sainsburys Welshpool", "Sainsbury's"],
    ["Sainsbury’s Blackfield", "Sainsbury's"],
    ["McColls West Hill", "McColl's"],
    ["Marks & Spencer Fairacres", "Marks & Spencer"],
    ["EUROSPAR Ardglass", "Eurospar"],
    ["Spar Porlock", "Spar"],
  ])("%s is at %s", (name, company) => {
    expect(companyFromName(name)).toBe(company);
  });

  it.each([
    "St Mark's Church",
    "Sparrows Nest Community Centre",
    "The Co-operative Funeral Care",
    "Hounslow Library",
    "",
  ])("%s names no chain", (name) => {
    expect(companyFromName(name)).toBeNull();
  });

  it("prefers the longer of two matching chains", () => {
    expect(companyFromName("Eurospar (Spar) Dolgellau")).toBe("Eurospar");
  });

  it("treats a missing name as no chain", () => {
    expect(companyFromName(null)).toBeNull();
    expect(companyFromName(undefined)).toBeNull();
  });
});

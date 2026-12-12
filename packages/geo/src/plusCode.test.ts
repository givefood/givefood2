import { describe, expect, it } from "vitest";
import { plusCodeGlobal, plusCodeGlobalFromLatLng } from "./plusCode";

// Expected codes are the ones Google's geocoder gave Django for these exact
// lat_lng values (read from live D1, Dec 2026), plus Google's own published
// examples, so the encoder is checked against Google rather than itself.
describe("plusCodeGlobal", () => {
  it.each([
    ["50.97143,-1.34982", "9C2WXMC2+H3"],
    ["52.6382077,-1.0568011", "9C4WJWQV+77"],
    ["56.29766919999999,-3.7006875", "9C8R77XX+3P"],
    ["52.1077999,0.9076426", "9F424W55+43"],
    ["55.127318,-6.653809", "9C7M48GW+WF"],
    ["58.46190790000001,-5.036176", "9CCPFX67+QG"],
    ["51.27015129999999,0.5245977000000001", "9F327GCF+3R"],
  ])("%s is %s", (latLng, code) => {
    expect(plusCodeGlobalFromLatLng(latLng)).toBe(code);
  });

  it("matches the reference implementation's published vectors", () => {
    expect(plusCodeGlobal(47.0000625, 8.0000625)).toBe("8FVC2222+22");
    expect(plusCodeGlobal(-41.2730625, 174.7859375)).toBe("4VCPPQGP+Q9");
  });

  it("clips the poles and wraps longitude", () => {
    expect(plusCodeGlobal(90, 1)).toBe("CFX3X2X2+X2");
    expect(plusCodeGlobal(1, 181)).toBe(plusCodeGlobal(1, -179));
  });

  it("is null for nothing to encode", () => {
    expect(plusCodeGlobalFromLatLng(null)).toBeNull();
    expect(plusCodeGlobalFromLatLng("")).toBeNull();
    expect(plusCodeGlobalFromLatLng("not,a pin")).toBeNull();
    expect(plusCodeGlobalFromLatLng("0,0")).toBeNull();
  });
});

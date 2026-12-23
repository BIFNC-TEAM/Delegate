import { describe, expect, it } from "vitest";

import {
  MISSING_REPRESENTATIVE_CREATE_FIELDS_MESSAGE,
  normalizeRepresentativeCreateBody,
} from "../app/api/dashboard/representatives/create-validation";

describe("dashboard representative creation validation", () => {
  it("returns friendly field errors instead of raw validation details", () => {
    const result = normalizeRepresentativeCreateBody({
      ownerName: "",
      representativeName: "   ",
    });

    expect(result).toEqual({
      ok: false,
      error: MISSING_REPRESENTATIVE_CREATE_FIELDS_MESSAGE,
      fieldErrors: {
        ownerName: "请填写 owner name",
        representativeName: "请填写 representative name",
      },
    });
  });

  it("trims valid input and omits empty optional fields", () => {
    const result = normalizeRepresentativeCreateBody({
      operationId: "53E54945-A110-4AF0-B4ED-279B6E627BAD",
      ownerName: " Lin ",
      representativeName: " Founder Rep ",
      slug: " ",
      tagline: " Helps users ",
    });

    expect(result).toEqual({
      ok: true,
      operationId: "53e54945-a110-4af0-b4ed-279b6e627bad",
      input: {
        ownerName: "Lin",
        representativeName: "Founder Rep",
        tagline: "Helps users",
      },
    });
  });
});

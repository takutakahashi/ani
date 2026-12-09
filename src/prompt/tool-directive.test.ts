import { describe, expect, it } from "vitest";
import { normalizeResponseInput } from "./normalize";
import { findToolDirective } from "./tool-directive";

describe("findToolDirective", () => {
  it("extracts a command id from a complete tool call", () => {
    expect(findToolDirective(normalizeResponseInput(" tool( list-files ) "))).toBe("list-files");
  });

  it("does not accept empty, nested, or surrounding input", () => {
    expect(findToolDirective(normalizeResponseInput("tool()"))).toBeUndefined();
    expect(findToolDirective(normalizeResponseInput("tool(shell(evil))"))).toBeUndefined();
    expect(findToolDirective(normalizeResponseInput("please tool(list-files)"))).toBeUndefined();
  });
});

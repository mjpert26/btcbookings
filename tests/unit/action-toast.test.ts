import { describe, expect, it } from "vitest";
import { actionToast } from "@/components/ui/Form";

describe("actionToast", () => {
  it("toasts success messages", () => {
    expect(actionToast({ status: "success", message: "Saved" }, false)).toEqual({ message: "Saved", tone: "success" });
    expect(actionToast({ status: "success", message: "Saved" }, true)).toEqual({ message: "Saved", tone: "success" });
  });

  it("toasts error messages only when asked (forms hidden after submitting)", () => {
    expect(actionToast({ status: "error", message: "Could not save" }, false)).toBeNull();
    expect(actionToast({ status: "error", message: "Could not save" }, true)).toEqual({ message: "Could not save", tone: "error" });
  });

  it("toasts nothing without a message", () => {
    expect(actionToast({ status: "success" }, true)).toBeNull();
    expect(actionToast({ status: "error" }, true)).toBeNull();
    expect(actionToast({ status: "idle" }, true)).toBeNull();
  });
});

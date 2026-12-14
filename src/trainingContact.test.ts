import { describe, it, expect } from "vitest";
import { TRAINING_CONTACT_URL } from "./utils/trainingContact";

/**
 * The compiler landing page is static HTML and cannot import the constant the
 * footer uses, so the two copies of the link are pinned to each other here.
 */
const compilerPage = Object.values(
  import.meta.glob("/public/abap-online-compiler.html", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>,
)[0];

describe("training contact link", () => {
  it("opens a prefilled issue on this repo", () => {
    const url = new URL(TRAINING_CONTACT_URL);
    expect(url.origin + url.pathname).toBe(
      "https://github.com/wharfe/abap-dojo/issues/new",
    );
    expect(url.searchParams.get("title")).toBeTruthy();
    // The issue is public, so the form itself has to say so.
    expect(url.searchParams.get("body")).toMatch(/public/i);
  });

  it("is the same link on /abap-online-compiler", () => {
    const doc = new DOMParser().parseFromString(compilerPage, "text/html");
    const hrefs = [...doc.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toContain(TRAINING_CONTACT_URL);
  });
});

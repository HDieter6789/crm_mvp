import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isHttpUrl, safeExternalHref } from "../../src/lib/safeUrl";

// Run with: npm run test:unit

describe("isHttpUrl (#32)", () => {
  it("accepts absolute http(s) URLs", () => {
    assert.equal(isHttpUrl("https://example.com/qa/angebot.pdf"), true);
    assert.equal(isHttpUrl("http://intranet.local/x"), true);
    assert.equal(isHttpUrl("  HTTPS://EXAMPLE.COM  "), true);
  });

  it("rejects other schemes and non-URLs", () => {
    for (const value of [
      "javascript:alert(document.cookie)",
      "JavaScript:alert(1)",
      " javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "ftp://example.com/x",
      "//example.com/x",
      "/relative/path",
      "kein link",
      "",
    ]) {
      assert.equal(isHttpUrl(value), false, value);
    }
  });
});

describe("safeExternalHref (#32)", () => {
  it("returns the normalized URL for http(s)", () => {
    assert.equal(safeExternalHref(" https://example.com/a b "), "https://example.com/a%20b");
  });

  it("returns undefined for unsafe or empty values", () => {
    assert.equal(safeExternalHref("javascript:alert(1)"), undefined);
    assert.equal(safeExternalHref(null), undefined);
    assert.equal(safeExternalHref(undefined), undefined);
    assert.equal(safeExternalHref(""), undefined);
  });
});

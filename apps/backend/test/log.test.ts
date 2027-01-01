import { describe, expect, it, vi } from "vitest";
import { getLogger } from "../src/log.js";

describe("logger redaction", () => {
  it("does not write credentials, personal email addresses, or request bodies", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      getLogger("test").error(
        'request body: {"email":"person@example.com","message":"keep private"} authorization: Bearer super-secret-token password=hunter2',
      );
      const output = write.mock.calls.map(([value]) => String(value)).join("");
      expect(output).toContain("[REDACTED]");
      expect(output).not.toContain("person@example.com");
      expect(output).not.toContain("keep private");
      expect(output).not.toContain("super-secret-token");
      expect(output).not.toContain("hunter2");
    } finally {
      write.mockRestore();
    }
  });
});

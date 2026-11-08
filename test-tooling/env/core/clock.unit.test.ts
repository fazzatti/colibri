import { assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { rejectedCloseTime } from "@/env/core/clock.ts";
import { ADMIN_FAILURE } from "@/env/core/error.ts";
const { describe, it } = recordColibriTests(import.meta.url);

describe("Native Core pre-application clock rejection", () => {
  it("only recovers an exact matching response with a newer Core clock", () => {
    const message =
      "Manual close time 2000 too early (last close time=1000, now=10000)";
    assertEquals(
      rejectedCloseTime(
        new ADMIN_FAILURE("Core response", {
          exception: message,
        }),
        2000n,
        1000n,
      ),
      11000n,
    );
    for (
      const body of [
        undefined,
        "transport text",
        {},
        { exception: 7 },
        { exception: "Another Core error" },
        { exception: message.replace("time 2000", "time 2001") },
        { exception: message.replace("time=1000,", "time=1001,") },
        { exception: message.replace("now=10000", "now=2000") },
      ]
    ) {
      assertEquals(
        rejectedCloseTime(
          new ADMIN_FAILURE("Core response", body),
          2000n,
          1000n,
        ),
        undefined,
      );
    }
    assertEquals(
      rejectedCloseTime(new TypeError("connection lost"), 2000n, 1000n),
      undefined,
    );
  });
});

# Host frame boundary guest

This test-only SDK 28 contract follows a constructor-specified chain of distinct
contract addresses. Each call writes its own persistent marker, so failure must
roll back all earlier writes. It does not use prohibited contract reentry.

Build with `stellar contract build --optimize`. The local build script gives this
guest a 16 KiB stack, reducing its initial linear memory. Host CPU, memory,
footprint and depth limits remain unchanged. The optimized module's actual
memory section must be checked before claiming that depth rather than another
resource limits execution.

Pinned host source includes the outer host-function frame in the depth count.
Prepare adjacent chain lengths around the 100-frame bound and verify actual
Core results before recording any success or failure as boundary evidence.
Source and compilation alone do not qualify the guest or establish parity.

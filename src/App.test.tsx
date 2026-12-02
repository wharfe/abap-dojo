import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { forwardRef, useEffect, useImperativeHandle } from "react";
import { render, act, screen, fireEvent } from "@testing-library/react";
import type { ExecutionSandboxHandle } from "./components/ExecutionSandbox";
import { repairHint } from "./utils/repairHint";

/**
 * A fake AbaplintWorker whose `onmessage` the test can drive directly, so a
 * "transpile-result" can be delivered on demand rather than waiting on the
 * real (heavy) abaplint pipeline. `vi.hoisted` is required because the
 * `vi.mock` factory below runs before this file's own top-level statements.
 */
const { workerInstances, FakeWorker } = vi.hoisted(() => {
  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    postMessage = vi.fn();
    terminate = vi.fn();
  }
  const workerInstances: FakeWorker[] = [];
  return { workerInstances, FakeWorker };
});

vi.mock("./workers/abaplintWorker?worker", () => ({
  default: class extends FakeWorker {
    constructor() {
      super();
      workerInstances.push(this);
    }
  },
}));

/**
 * Real ExecutionSandbox fetches a Vite-resolved bundle URL jsdom cannot serve
 * (see ExecutionSandbox.test.tsx). This suite is about what App.tsx does
 * BEFORE the sandbox ever gets involved, so a stub handle is enough — and
 * makes "the sandbox was never asked to execute anything" a direct assertion
 * instead of an inference from iframe absence.
 */
const executeMock = vi.fn();
const stopMock = vi.fn();
// Captures the callback props App.tsx passes to <ExecutionSandbox> on the
// most recent render, so a test can play the sandbox's side of the message
// contract (onDone/onTimeout/onStopped/...) without a real iframe.
let sandboxProps: {
  onOutput: (lines: string[], requestId: string) => void;
  onError: (
    message: string,
    requestId: string,
    kind: "runtime" | "load",
    outputLines: number,
  ) => void;
  onDone: (requestId: string, outputLines: number) => void;
  onTimeout: (requestId: string, outputLines: number) => void;
  onStopped: (requestId: string, outputLines: number) => void;
  onCancel: (requestId: string) => void;
} | null = null;
vi.mock("./components/ExecutionSandbox", () => ({
  ExecutionSandbox: forwardRef<ExecutionSandboxHandle>(function StubSandbox(
    props,
    ref,
  ) {
    // Capturing `props` in an effect (not directly in the render body) keeps
    // this stub a pure render function; the effect flushes before `act()`
    // returns, so it is still visible to the assertion that follows.
    useEffect(() => {
      sandboxProps = props as NonNullable<typeof sandboxProps>;
    });
    useImperativeHandle(ref, () => ({ execute: executeMock, stop: stopMock }));
    return null;
  }),
  EXECUTION_TIMEOUT_SECONDS: 15,
}));

// `track` no-ops unless `window.gtag` is set (see analytics.ts), which is not
// the point of this suite. Mocking it directly makes "exactly one run_result"
// assertable regardless of that gate.
const trackMock = vi.fn();
vi.mock("./utils/analytics", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./utils/analytics")>();
  return { ...actual, track: trackMock };
});

// Imported after the mocks above so App.tsx picks them up.
const { default: App } = await import("./App");

/**
 * The `requestId` App.tsx generated for its most recent "transpile" post —
 * the real abaplintWorker.ts echoes this back verbatim on both
 * "transpile-result" and "transpile-error" (see the requestId correlation
 * fix). Tests that hand-drive `worker.onmessage` need this to build a
 * response that looks like it actually answers the run currently in flight.
 */
function lastTranspileRequestId(worker: InstanceType<typeof FakeWorker>): string {
  const calls = worker.postMessage.mock.calls as Array<
    [{ type: string; requestId?: string }]
  >;
  const call = [...calls].reverse().find(([msg]) => msg.type === "transpile");
  if (!call || call[0].requestId === undefined) {
    throw new Error("no transpile request was posted");
  }
  return call[0].requestId;
}

/**
 * Deliver the worker's second reply — the one the real abaplintWorker.ts
 * always sends after its verdict (#67/#75). Nothing in App.tsx sends
 * `run_result` for a run that ended on a verdict until this arrives, so a
 * test that ends a run and then counts events has to play this side of the
 * protocol or it is asserting against a half-finished round trip.
 */
function deliverFollowUp(
  worker: InstanceType<typeof FakeWorker>,
  message: { type: "syntax-hint" | "silent-loss" } & Record<string, unknown>,
) {
  act(() => {
    worker.onmessage?.({ data: message } as MessageEvent);
  });
}

describe("App — Stop during the transpile round trip", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    workerInstances.length = 0;
    executeMock.mockClear();
    stopMock.mockReset();
    trackMock.mockClear();
    sandboxProps = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Review fix: pressing Stop while still waiting on the abaplint worker (the
  // run never reached the sandbox, so `sandboxRef.current.stop()` reports
  // `false` — it does not own this requestId) must still end the run exactly
  // once, with the `stopped` outcome, and must not let the transpile-result
  // that eventually arrives start an execution nobody asked for anymore.
  // Whether `stop()` is even called is not the point here — what matters is
  // that App falls back to ending the run itself when told it isn't owned.
  it("ends the run once as `stopped` and swallows the late transpile-result", async () => {
    render(<App />);

    // Let scheduleIdle's fallback timer boot the (fake) abaplint worker.
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(workerInstances).toHaveLength(1);
    const worker = workerInstances[0];

    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    // "transpile" was posted; the worker has not answered yet, so the run is
    // still in the round trip this test targets.
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "transpile" }),
    );

    // stopMock's default (unconfigured) return is `undefined`, which is
    // falsy — the sandbox never owned this requestId (execute() was never
    // called), matching what the real ExecutionSandbox would report.
    fireEvent.click(screen.getByRole("button", { name: /Stop/i }));

    // Exactly one run_result, reporting the user's own choice.
    const runResultCalls = trackMock.mock.calls.filter(
      ([name]) => name === "run_result",
    );
    expect(runResultCalls).toHaveLength(1);
    expect(runResultCalls[0][1]).toMatchObject({ outcome: "stopped" });
    expect(executeMock).not.toHaveBeenCalled();

    // The transpile worker answers late, after the user already gave up on
    // this run. Nothing should start. Echoing the run's own requestId here
    // (rather than omitting it) shows the guard rejects it on
    // `playgroundRequestIdRef.current` being cleared, not merely on a
    // requestId mismatch.
    const abandonedRequestId = lastTranspileRequestId(worker);
    act(() => {
      worker.onmessage?.({
        data: {
          type: "transpile-result",
          js: "console.log(1)",
          requestId: abandonedRequestId,
        },
      } as MessageEvent);
    });

    expect(executeMock).not.toHaveBeenCalled();
    const runResultCallsAfter = trackMock.mock.calls.filter(
      ([name]) => name === "run_result",
    );
    expect(runResultCallsAfter).toHaveLength(1);

    // Back to Run, not stuck showing Stop for a run that no longer exists.
    // getByRole throws if the button is not found, which is the assertion.
    screen.getByRole("button", { name: /Run/i });
  });
});

describe("App — a stale transpile response from an abandoned run must not affect a later run", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    workerInstances.length = 0;
    executeMock.mockClear();
    stopMock.mockReset();
    trackMock.mockClear();
    sandboxProps = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Gate3 fix (CRITICAL 1): Run A -> Stop while A is still transpiling -> Run
  // B (fresh requestId) -> A's transpile-result finally arrives. Before the
  // requestId correlation fix, the guard on "transpile-result" was only
  // `if (playgroundRequestIdRef.current)` — true again once Run B set it —
  // so A's JS would execute under B's requestId, and a `transpile-error`
  // reply from A would incorrectly end B's run. Both must be impossible now
  // that the response is matched against the requestId App actually sent.
  it("ignores a stale transpile-result and lets Run B proceed on its own reply", async () => {
    render(<App />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const worker = workerInstances[0];

    // Run A, then Stop it before the worker answers.
    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    const requestIdA = lastTranspileRequestId(worker);
    fireEvent.click(screen.getByRole("button", { name: /Stop/i }));
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(1);

    // Run B — a fresh requestId is now current.
    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    const requestIdB = lastTranspileRequestId(worker);
    expect(requestIdB).not.toBe(requestIdA);

    // A's transpile-result finally lands, carrying A's own (stale) requestId.
    act(() => {
      worker.onmessage?.({
        data: { type: "transpile-result", js: "console.log('A')", requestId: requestIdA },
      } as MessageEvent);
    });

    // A's JS must never reach the sandbox — neither as a fresh execution nor
    // attributed to B.
    expect(executeMock).not.toHaveBeenCalled();
    // Still exactly one run_result (A's `stopped`) — B has not resolved yet,
    // and the stale reply must not have produced a second one for it.
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(1);

    // B's own reply now arrives and must be the one that actually executes.
    act(() => {
      worker.onmessage?.({
        data: { type: "transpile-result", js: "console.log('B')", requestId: requestIdB },
      } as MessageEvent);
    });
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(executeMock).toHaveBeenCalledWith("console.log('B')", requestIdB);
  });

  // Same scenario, but A's stale reply is a transpile-error. Before the fix
  // this called `endRun`, emitting a spurious `run_result` for B (which had
  // not failed) and, since `endRun` clears nothing about B's own in-flight
  // request, left B's eventual real transpile-result still trying to execute
  // — i.e. two `run_result`s for one `run_click`.
  it("ignores a stale transpile-error and does not end Run B", async () => {
    render(<App />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const worker = workerInstances[0];

    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    const requestIdA = lastTranspileRequestId(worker);
    fireEvent.click(screen.getByRole("button", { name: /Stop/i }));

    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    const requestIdB = lastTranspileRequestId(worker);
    trackMock.mockClear();

    // A's transpile-error finally lands.
    act(() => {
      worker.onmessage?.({
        data: {
          type: "transpile-error",
          kind: "syntax",
          message: "boom",
          requestId: requestIdA,
        },
      } as MessageEvent);
    });

    // Must not have ended B: no run_result from this stale reply.
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(0);

    // B can still finish normally afterwards.
    act(() => {
      worker.onmessage?.({
        data: { type: "transpile-result", js: "console.log('B')", requestId: requestIdB },
      } as MessageEvent);
    });
    expect(executeMock).toHaveBeenCalledWith("console.log('B')", requestIdB);
  });
});

describe("App — Stop ownership must come from the sandbox, not an inferred timer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    workerInstances.length = 0;
    executeMock.mockClear();
    stopMock.mockReset();
    trackMock.mockClear();
    sandboxProps = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Reproduction (historical): this used to fail because a single shared
  // `workerWatchdogRef` was armed by both handleRun and handleValidate — that
  // ref has since been split into `playgroundWatchdogRef` and
  // `validationWatchdogRef` (see #49), so this scenario no longer applies to
  // the watchdog at all. Kept here because `handleStopClick`'s requestId
  // guard is a separate mechanism this test still exercises: run a
  // Playground program to completion of the transpile round trip (so the
  // sandbox, not App, now owns it) → switch to Validator and start (and
  // abandon) a validation → switch back to Playground → click Stop. Before
  // the original fix, handleStopClick could end the Playground run itself
  // even though the sandbox was still actually running it. That run
  // finishing later would then emit a SECOND run_result for the one
  // run_click (CLAUDE.md's definition of an orphaned execution).
  it("does not end a run the sandbox still owns just because a validation later armed the same watchdog ref", async () => {
    render(<App />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const worker = workerInstances[0];

    // Start a Playground run and let it reach the sandbox.
    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    act(() => {
      worker.onmessage?.({
        data: {
          type: "transpile-result",
          js: "js",
          requestId: lastTranspileRequestId(worker),
        },
      } as MessageEvent);
    });
    expect(executeMock).toHaveBeenCalledTimes(1);
    const playgroundRequestId = executeMock.mock.calls[0][1] as string;
    trackMock.mockClear();

    // Switch to Validator and click Validate — this posts "validate" and
    // arms `validationWatchdogRef`, which is separate from the
    // `playgroundWatchdogRef` handleRun armed above (see #49).
    fireEvent.click(screen.getByRole("button", { name: /AI Validator/i }));
    fireEvent.click(screen.getByRole("button", { name: /Validate/i }));
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "validate" }),
    );

    // Back to Playground — the sandbox still owns playgroundRequestId, and
    // the real ExecutionSandbox.stop() would return true for it.
    fireEvent.click(screen.getByRole("button", { name: "Playground" }));
    stopMock.mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: /Stop/i }));

    expect(stopMock).toHaveBeenCalledWith(playgroundRequestId);
    // App must not have ended the run itself: the sandbox took
    // responsibility, so no run_result should be emitted from this click —
    // only the (still pending) run itself, or the sandbox's own onStopped,
    // may produce one.
    const runResultCalls = trackMock.mock.calls.filter(
      ([name]) => name === "run_result",
    );
    expect(runResultCalls).toHaveLength(0);
  });

  // Mid-transpile case still works after the fix: `stop()` reports `false`
  // (the run never reached the sandbox), so App falls back to ending the run
  // itself. This is the same scenario as the "ends the run once as `stopped`"
  // test above, phrased for this suite's fix (`handleStopClick` reads only
  // `playgroundRequestIdRef` and `playgroundWatchdogRef`, never a shared
  // watchdog ref).
  it("still ends the run itself when stop() reports it does not own the request", async () => {
    render(<App />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const worker = workerInstances[0];

    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "transpile" }),
    );

    // stopMock's default (unconfigured) return is undefined — falsy, exactly
    // what the real ExecutionSandbox.stop() returns when the requestId never
    // reached it.
    fireEvent.click(screen.getByRole("button", { name: /Stop/i }));

    const runResultCalls = trackMock.mock.calls.filter(
      ([name]) => name === "run_result",
    );
    expect(runResultCalls).toHaveLength(1);
    expect(runResultCalls[0][1]).toMatchObject({ outcome: "stopped" });
  });
});

describe("App — a terminal event with no requestId must never be routed to an idle validation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    workerInstances.length = 0;
    executeMock.mockClear();
    stopMock.mockReset();
    trackMock.mockClear();
    sandboxProps = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Reproduction: supervisor.js used to stamp a "stopped" reply to a "stop"
  // that arrived before any "execute" with its own not-yet-set module-level
  // `requestId`, i.e. `null`. App's dispatch sites compared that against
  // `validationRequestIdRef.current`, which is ALSO `null` whenever no
  // validation is running — `null === null` routed the event straight into
  // `endValidationRuntime`, marking a validation's runtime stage as failed
  // even though no validation exists, and never touching the real Playground
  // run at all (which then has no terminal event of its own, permanently
  // stuck showing Stop).
  it("routes a stopped reply with requestId null to Playground's endRun, not the idle validation", async () => {
    render(<App />);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    // Switch to Validator mode so the runtime stage is on screen, but never
    // start a validation — validationRequestIdRef.current stays null.
    fireEvent.click(screen.getByRole("button", { name: /AI Validator/i }));
    expect(sandboxProps).not.toBeNull();

    act(() => {
      sandboxProps!.onStopped(null as unknown as string, 3);
    });

    // The idle validation's runtime stage must be untouched — this event was
    // never validation's, so nothing should mark it failed.
    expect(screen.queryByText("Execution stopped.")).toBeNull();
  });
});

describe("App — Playground and Validator each own their own watchdog (#49)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    workerInstances.length = 0;
    executeMock.mockClear();
    stopMock.mockReset();
    trackMock.mockClear();
    sandboxProps = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Gate3 fix (IMPORTANT 3): before this fix, `workerWatchdogRef` was a
  // single ref armed by both handleRun and handleValidate. Starting a
  // validation, then starting (and completing) a Playground run while the
  // validation was still awaiting its own worker reply, re-armed the shared
  // ref for Playground and then disarmed it when Playground finished —
  // silently stripping the validation's deadlock breaker. If the abaplint
  // worker then stalled on the validation, `isValidating` never returned to
  // false. This test proves the validation's watchdog still fires on
  // schedule even though a whole Playground run started and completed while
  // it was pending.
  it("a completed Playground run leaves a concurrent validation's watchdog armed", async () => {
    render(<App />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const worker = workerInstances[0];

    // Start a validation and leave it pending (no reply yet).
    fireEvent.click(screen.getByRole("button", { name: /AI Validator/i }));
    fireEvent.click(screen.getByRole("button", { name: /Validate/i }));
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "validate" }),
    );

    // Switch to Playground, run to completion.
    fireEvent.click(screen.getByRole("button", { name: "Playground" }));
    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    const playgroundRequestId = lastTranspileRequestId(worker);
    act(() => {
      worker.onmessage?.({
        data: {
          type: "transpile-result",
          js: "js",
          requestId: playgroundRequestId,
        },
      } as MessageEvent);
    });
    expect(executeMock).toHaveBeenCalledWith("js", playgroundRequestId);
    act(() => {
      sandboxProps!.onDone(playgroundRequestId, 1);
    });
    // The worker's follow-up for this run — App holds `run_result` until it
    // lands (or 20s pass), so without it the count below is 0.
    deliverFollowUp(worker, {
      type: "silent-loss",
      requestId: playgroundRequestId,
      completed: true,
    });
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(1);

    // The validation never got a reply. If Playground's completion had
    // disarmed the shared ref (the pre-fix bug), this timeout would never
    // fire and no `validate_result` would ever be tracked.
    act(() => {
      vi.advanceTimersByTime(20000);
    });
    const validateResultCalls = trackMock.mock.calls.filter(
      ([name]) => name === "validate_result",
    );
    expect(validateResultCalls).toHaveLength(1);
    expect(validateResultCalls[0][1]).toMatchObject({ outcome: "fail" });
  });

  // Symmetric case: a validation completing normally must not strip
  // Playground's watchdog. Before the fix, `endValidationRuntime`'s
  // `disarmWorkerWatchdog()` would clear the very timer Playground was
  // relying on to ever end a run whose transpile reply never arrives.
  it("a completed validation leaves a concurrent Playground run's watchdog armed", async () => {
    render(<App />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const worker = workerInstances[0];

    // Start a Playground run and leave it pending (no reply yet).
    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "transpile" }),
    );

    // Switch to Validator and complete a validation via a syntax failure —
    // the shortest path to `isValidating` going back to false.
    fireEvent.click(screen.getByRole("button", { name: /AI Validator/i }));
    fireEvent.click(screen.getByRole("button", { name: /Validate/i }));
    act(() => {
      worker.onmessage?.({
        data: {
          type: "validate-stage-result",
          stage: "transpile",
          result: { status: "fail", error: "syntax error" },
        },
      } as MessageEvent);
    });
    expect(
      trackMock.mock.calls.filter(([name]) => name === "validate_result"),
    ).toHaveLength(1);

    // Playground's transpile reply never arrived. If validation's completion
    // had disarmed the shared ref (the pre-fix bug), this timeout would
    // never fire and Playground would stay "running" forever.
    act(() => {
      vi.advanceTimersByTime(20000);
    });
    const runResultCalls = trackMock.mock.calls.filter(
      ([name]) => name === "run_result",
    );
    expect(runResultCalls).toHaveLength(1);
    expect(runResultCalls[0][1]).toMatchObject({ outcome: "stalled" });
  });

  // #50: requestId correlation alone does not cover this — the stalled id
  // genuinely IS still "current" when the late reply arrives, because
  // nothing used to clear it. This is the case the test above stops short
  // of: it advances past the stalled watchdog but never delivers the late
  // transpile-result, so the hole went uncaught. Reproduction: start a run,
  // let the watchdog fire, then deliver a transpile-result carrying that
  // same (still-current, pre-fix) requestId. Before the fix this passed the
  // guard in attachWorkerHandlers and handed the stale JS to the sandbox to
  // execute, which would eventually report `done` and emit a second
  // `run_result` for the one `run_click`.
  it("does not execute a transpile-result that arrives after the stalled watchdog already ended the run", async () => {
    // Guard against mode bleeding in from an earlier test in this suite: mode
    // is read from `window.location.hash` at mount, and other tests here
    // switch to Validator via handleModeChange (which writes `#mode=...`)
    // without switching back.
    window.location.hash = "";
    render(<App />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const worker = workerInstances[0];

    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    const requestId = lastTranspileRequestId(worker);

    // The stalled watchdog fires — this is the run's only terminal event.
    act(() => {
      vi.advanceTimersByTime(20000);
    });
    const runResultCallsAfterStall = trackMock.mock.calls.filter(
      ([name]) => name === "run_result",
    );
    expect(runResultCallsAfterStall).toHaveLength(1);
    expect(runResultCallsAfterStall[0][1]).toMatchObject({ outcome: "stalled" });

    // The late reply for the same run arrives afterwards.
    act(() => {
      worker.onmessage?.({
        data: { type: "transpile-result", js: "js", requestId },
      } as MessageEvent);
    });

    // The sandbox must never be asked to execute the stale JS, and no
    // second run_result must appear.
    expect(executeMock).not.toHaveBeenCalled();
    const runResultCallsAfterLateReply = trackMock.mock.calls.filter(
      ([name]) => name === "run_result",
    );
    expect(runResultCallsAfterLateReply).toHaveLength(1);
  });
});

describe("App — the worker's follow-up message (#67/#75)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    workerInstances.length = 0;
    executeMock.mockClear();
    stopMock.mockReset();
    trackMock.mockClear();
    sandboxProps = null;
    window.location.hash = "";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The OutputPanel's `data-search`, or undefined when nothing carries it. */
  function searchStateOf(view: ReturnType<typeof render>): string | null | undefined {
    return view.container.querySelector("[data-search]")?.getAttribute("data-search");
  }

  /** Render, boot the fake worker, press Run, and hand back the run in flight. */
  function startRun() {
    const view = render(<App />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const worker = workerInstances[0];
    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    return { view, worker, requestId: lastTranspileRequestId(worker) };
  }

  /** The verdict half of a syntax failure, as the worker now sends it. */
  function deliverSyntaxVerdict(
    worker: InstanceType<typeof FakeWorker>,
    requestId: string,
  ) {
    act(() => {
      worker.onmessage?.({
        data: {
          type: "transpile-error",
          kind: "syntax",
          message: "Statement does not exist",
          line: 3,
          requestId,
        },
      } as MessageEvent);
    });
  }

  const repair = { kind: "missing_period" as const, line: 3 };

  // The verdict is shown immediately and the hint is appended when it lands.
  // This is the whole of 手段 A from the user's side: the two used to arrive
  // together, and a slow search delayed both past the watchdog (#75).
  it("shows the error at once and appends the hint when the follow-up lands", () => {
    const { view, worker, requestId } = startRun();
    deliverSyntaxVerdict(worker, requestId);

    // Already on screen, with no hint yet.
    expect(view.container.textContent).toContain("Statement does not exist");
    expect(view.container.textContent).not.toContain(repairHint(repair));
    // ...and nothing has been measured yet: the follow-up is what completes it.
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(0);
    expect(searchStateOf(view)).toBe("pending");

    deliverFollowUp(worker, { type: "syntax-hint", requestId, repair });

    expect(view.container.textContent).toContain(repairHint(repair));
    expect(searchStateOf(view)).toBe("done");
    const calls = trackMock.mock.calls.filter(([name]) => name === "run_result");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      outcome: "syntax_error",
      syntax_repair: "missing_period",
    });
  });

  // The follow-up never comes. The run must still be measured — once — just
  // without the parameters that message carries. 不変条件 6.
  it("sends run_result without the search parameters if no follow-up arrives", () => {
    const { worker, requestId } = startRun();
    deliverSyntaxVerdict(worker, requestId);

    act(() => {
      vi.advanceTimersByTime(20000);
    });

    const calls = trackMock.mock.calls.filter(([name]) => name === "run_result");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ outcome: "syntax_error" });
    expect(calls[0][1]).not.toHaveProperty("syntax_repair", "missing_period");
    // A follow-up that turns up afterwards must not produce a second event.
    deliverFollowUp(worker, { type: "syntax-hint", requestId, repair });
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(1);
  });

  // A's answer must not be attached to B — the same correlation bug as
  // #42/#50, one message later.
  it("does not attach run A's follow-up to run B", () => {
    const { view, worker, requestId: requestIdA } = startRun();
    deliverSyntaxVerdict(worker, requestIdA);
    trackMock.mockClear();

    // B starts. A's result was still pending, so it is flushed as it stands.
    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    const requestIdB = lastTranspileRequestId(worker);
    expect(requestIdB).not.toBe(requestIdA);
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(1);
    trackMock.mockClear();

    // A's follow-up finally lands.
    deliverFollowUp(worker, { type: "syntax-hint", requestId: requestIdA, repair });

    // Nothing for B: no event, no hint on screen, and B is still waiting.
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(0);
    expect(view.container.textContent).not.toContain(repairHint(repair));
    expect(searchStateOf(view)).toBe("pending");
  });

  // 不変条件 8. `stalled` is the finding that the worker is not answering, so
  // waiting for one more message from it would only widen the window in which
  // the tab can close and the event be lost.
  it("does not wait for a follow-up when the run ends `stalled`", () => {
    const { view, worker, requestId } = startRun();

    act(() => {
      vi.advanceTimersByTime(20000);
    });

    const calls = trackMock.mock.calls.filter(([name]) => name === "run_result");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ outcome: "stalled" });
    // And `data-search` reaches `done` here rather than waiting on a message
    // that may never come — an e2e negative assertion hangs otherwise
    // (Gate2 1 周目 H2).
    expect(searchStateOf(view)).toBe("done");

    // The worker recovers and answers late: no hint is appended to the
    // "engine stopped responding" message, and no second event.
    deliverFollowUp(worker, { type: "syntax-hint", requestId, repair });
    expect(view.container.textContent).not.toContain(repairHint(repair));
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(1);
  });

  // The `pagehide` flush. It is the one flush path with nothing else standing
  // behind it: the tab is going away, so the 20s backstop will never fire and
  // no later Run will come along to push the parked result out. Also the path
  // most easily broken in silence — `flushPendingResult` is handed to
  // addEventListener directly, so an `Event` argument would type-check.
  it("flushes the waiting result on pagehide", () => {
    const { worker, requestId } = startRun();
    deliverSyntaxVerdict(worker, requestId);
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(0);

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });

    const calls = trackMock.mock.calls.filter(([name]) => name === "run_result");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ outcome: "syntax_error" });
    // The follow-up never landed, so the parameters it carries are absent —
    // the payload is the one the run parked, not a rebuilt one.
    expect(calls[0][1]).not.toHaveProperty("syntax_repair", "missing_period");

    // A second pagehide, and the backstop firing afterwards, must not add a
    // second event for the one run_click.
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
      vi.advanceTimersByTime(20000);
    });
    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(1);
  });

  // The tab was closed while a result was waiting. The event is lost by
  // design (不変条件 6 names this as the one loss); what must not happen is a
  // timer firing into an unmounted tree.
  it("drops the waiting result when the component unmounts", () => {
    const { view, worker, requestId } = startRun();
    deliverSyntaxVerdict(worker, requestId);
    trackMock.mockClear();

    view.unmount();
    act(() => {
      vi.advanceTimersByTime(20000);
    });

    expect(
      trackMock.mock.calls.filter(([name]) => name === "run_result"),
    ).toHaveLength(0);
  });

  /**
   * App → the real `track` → `window.gtag`, end to end inside jsdom. The rest
   * of this file mocks `track` so it can count events; here the mock calls
   * through to the real one, so what reaches the stub is what the runtime
   * allowlist actually lets out. The worker's classifier is tested on its
   * own (syntaxDiagnostics.test.ts); this pins that App carries its output.
   */
  it("hands the structure diagnostics to gtag on a structure syntax error", async () => {
    const actual = await vi.importActual<typeof import("./utils/analytics")>(
      "./utils/analytics",
    );
    trackMock.mockImplementation(actual.track);
    const gtag = vi.fn();
    window.gtag = gtag;
    try {
      const { worker, requestId } = startRun();
      act(() => {
        worker.onmessage?.({
          data: {
            type: "transpile-error",
            kind: "syntax",
            message: "Expected ENDMETHOD",
            line: 1,
            syntaxDiagnostics: {
              key: "structure",
              errorCount: 1,
              structureKind: "expected",
              structureNode: "ENDMETHOD",
            },
            requestId,
          },
        } as MessageEvent);
      });
      deliverFollowUp(worker, { type: "syntax-hint", requestId });

      const sent = gtag.mock.calls.filter(([, name]) => name === "run_result");
      expect(sent).toHaveLength(1);
      expect(sent[0][2]).toMatchObject({
        outcome: "syntax_error",
        syntax_key: "structure",
        syntax_error_count: 1,
        structure_kind: "expected",
        structure_node: "ENDMETHOD",
      });
      // The message the user reads never travels.
      expect(JSON.stringify(sent[0][2])).not.toContain("Expected");
    } finally {
      delete window.gtag;
      trackMock.mockReset();
    }
  });

  it("hands check_kind / missing_namespace to gtag on a check_syntax error (#56)", async () => {
    const actual = await vi.importActual<typeof import("./utils/analytics")>(
      "./utils/analytics",
    );
    trackMock.mockImplementation(actual.track);
    const gtag = vi.fn();
    window.gtag = gtag;
    try {
      const { worker, requestId } = startRun();
      act(() => {
        worker.onmessage?.({
          data: {
            type: "transpile-error",
            kind: "syntax",
            message: "Class cl_salv_table not found",
            line: 1,
            syntaxDiagnostics: {
              key: "check_syntax",
              errorCount: 1,
              checkKind: "missing_object",
              missingNamespace: "sap",
            },
            requestId,
          },
        } as MessageEvent);
      });
      deliverFollowUp(worker, { type: "syntax-hint", requestId });

      const sent = gtag.mock.calls.filter(([, name]) => name === "run_result");
      expect(sent).toHaveLength(1);
      expect(sent[0][2]).toMatchObject({
        outcome: "syntax_error",
        syntax_key: "check_syntax",
        syntax_error_count: 1,
        check_kind: "missing_object",
        missing_namespace: "sap",
      });
      // The message the user reads never travels.
      expect(JSON.stringify(sent[0][2])).not.toContain("cl_salv_table");
    } finally {
      delete window.gtag;
      trackMock.mockReset();
    }
  });
});

// The worker boots at the first idle moment. A Run or Validate pressed before
// that used to post to a null worker: nothing was sent, and 20s later the
// watchdog told the user the engine had stopped responding (#47). Measured
// on WebKit, whose idle fallback is a 200ms timer: under load the click
// landed ~130ms after load and the worker was created ~290ms.
describe("App — a Run or Validate pressed before the worker has booted (#47)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    workerInstances.length = 0;
    executeMock.mockClear();
    stopMock.mockReset();
    trackMock.mockClear();
    sandboxProps = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("boots the worker on the spot and sends the transpile", () => {
    render(<App />);
    expect(workerInstances).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /Run/i }));

    expect(workerInstances).toHaveLength(1);
    expect(workerInstances[0].postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "transpile" }),
    );

    // The idle boot that was still scheduled must not start a second worker.
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(workerInstances).toHaveLength(1);
  });

  it("boots the worker on the spot and sends the validation", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /AI Validator/i }));
    expect(workerInstances).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /Validate/i }));

    expect(workerInstances).toHaveLength(1);
    expect(workerInstances[0].postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "validate" }),
    );
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(workerInstances).toHaveLength(1);
  });
});

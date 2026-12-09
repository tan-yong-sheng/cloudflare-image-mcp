import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { AdminKeyProvider, useAdminKey } from "./admin-key";

function SessionProbe() {
  const { adminKey, sessionId, isCurrentSession, lock, unlock } = useAdminKey();
  const [validAtLock, setValidAtLock] = useState<boolean | null>(null);

  return (
    <>
      <button onClick={() => unlock("management-key")}>Unlock</button>
      <button
        onClick={() => {
          const endingSession = sessionId;
          lock();
          setValidAtLock(isCurrentSession(endingSession));
        }}
      >
        Lock and check
      </button>
      <span data-testid="session-valid">
        {String(adminKey !== null && isCurrentSession(sessionId))}
      </span>
      <span data-testid="session-id">{sessionId}</span>
      <span data-testid="valid-at-lock">{String(validAtLock)}</span>
    </>
  );
}

describe("admin key session validity", () => {
  it("invalidates the ending session synchronously when locked", () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <AdminKeyProvider>
          <SessionProbe />
        </AdminKeyProvider>
      </QueryClientProvider>
    );

    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(screen.getByTestId("session-valid").textContent).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Lock and check" }));
    expect(screen.getByTestId("valid-at-lock").textContent).toBe("false");
    expect(screen.getByTestId("session-valid").textContent).toBe("false");
  });

  it("advances the session ID when the panel is unlocked again after locking", () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <AdminKeyProvider>
          <SessionProbe />
        </AdminKeyProvider>
      </QueryClientProvider>
    );

    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(screen.getByTestId("session-valid").textContent).toBe("true");
    const firstSessionId = screen.getByTestId("session-id").textContent;

    fireEvent.click(screen.getByRole("button", { name: "Lock and check" }));
    expect(screen.getByTestId("valid-at-lock").textContent).toBe("false");
    expect(screen.getByTestId("session-valid").textContent).toBe("false");
    expect(screen.getByTestId("session-id").textContent).toBe(firstSessionId);

    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(screen.getByTestId("session-valid").textContent).toBe("true");
    expect(screen.getByTestId("session-id").textContent).not.toBe(
      firstSessionId
    );
  });
});

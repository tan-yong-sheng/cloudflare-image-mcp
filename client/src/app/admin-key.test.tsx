import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { AdminKeyProvider, useAdminKey } from "./admin-key";
import { AuthProvider, useAuth } from "./auth";

function SessionProbe() {
  const { adminKey, sessionId, isCurrentSession, lock, unlock } = useAdminKey();
  const { logout } = useAuth();
  const [validAtLock, setValidAtLock] = useState<boolean | null>(null);

  return (
    <>
      <button onClick={() => unlock("management-key")}>Unlock</button>
      <button onClick={() => logout()}>Sign out</button>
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
  afterEach(() => {
    window.sessionStorage.clear();
  });

  function renderProbe() {
    const client = new QueryClient();
    return render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <AdminKeyProvider>
            <SessionProbe />
          </AdminKeyProvider>
        </AuthProvider>
      </QueryClientProvider>
    );
  }

  it("invalidates the ending session synchronously when locked", () => {
    renderProbe();

    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(screen.getByTestId("session-valid").textContent).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Lock and check" }));
    expect(screen.getByTestId("valid-at-lock").textContent).toBe("false");
    expect(screen.getByTestId("session-valid").textContent).toBe("false");
  });

  it("advances the session ID when the panel is unlocked again after locking", () => {
    renderProbe();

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

  it("advances the session ID when the bearer key is replaced", () => {
    window.sessionStorage.setItem("api_key", "bearer-key");
    renderProbe();

    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    const firstSessionId = screen.getByTestId("session-id").textContent;

    // Signing out replaces the bearer key, so a request the previous
    // bearer left in flight no longer names the live session.
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(screen.getByTestId("session-id").textContent).not.toBe(
      firstSessionId
    );
  });
});

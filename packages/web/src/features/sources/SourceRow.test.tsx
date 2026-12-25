import type { Source } from "@submerge/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SourceRowShell } from "./SourceRow";

function makeSource(over: Partial<Source> = {}): Source {
  return {
    id: 1,
    kind: "sub",
    value: "https://provider.example/sub",
    label: "Opengate",
    hwid: true,
    clientProfile: "clash",
    enabled: true,
    sortOrder: 0,
    proxies: [{ name: "NL", type: "vless", server: "1.1.1.1", port: 443 }],
    meta: null,
    updatedAt: "2026-12-25 10:00:00",
    createdAt: "2026-12-25 09:00:00",
    ...over,
  };
}

const baseProps = {
  handle: <span />,
  onToggle: vi.fn(),
  onRefresh: vi.fn(),
  onRemove: vi.fn(),
};

describe("SourceRowShell clientProfile toggle", () => {
  it("toggles between Clash and Happ on HTTP sub sources and respects busy state", () => {
    const onClientProfileChange = vi.fn();
    const { rerender } = render(
      <SourceRowShell
        {...baseProps}
        source={makeSource({ clientProfile: "clash" })}
        onClientProfileChange={onClientProfileChange}
      />,
    );

    const btn = screen.getByRole("button", {
      name: "Профиль клиента: Clash. Переключить на Happ",
    });
    fireEvent.click(btn);
    expect(onClientProfileChange).toHaveBeenCalledWith("happ");

    rerender(
      <SourceRowShell
        {...baseProps}
        source={makeSource({ clientProfile: "happ" })}
        onClientProfileChange={onClientProfileChange}
        busy={true}
      />,
    );
    const busyBtn = screen.getByRole("button", {
      name: "Профиль клиента: Happ. Переключить на Clash",
    });
    expect(busyBtn).toBeDisabled();
  });

  it("renders a read-only profile badge in overlay mode without a button", () => {
    render(
      <SourceRowShell
        {...baseProps}
        source={makeSource({ clientProfile: "clash" })}
        onClientProfileChange={vi.fn()}
        overlay={true}
      />,
    );

    expect(screen.queryByRole("button", { name: /Профиль клиента/ })).toBeNull();
    expect(screen.getByText("Clash")).toBeInTheDocument();
  });

  it("hides the profile switcher on happ:// and single-node sources", () => {
    const { rerender } = render(
      <SourceRowShell
        {...baseProps}
        source={makeSource({ kind: "happ", value: "happ://crypt5/abc" })}
        onClientProfileChange={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Профиль клиента/ })).toBeNull();

    rerender(
      <SourceRowShell
        {...baseProps}
        source={makeSource({ kind: "vless", value: "vless://uuid@ex.com:443#A" })}
        onClientProfileChange={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Профиль клиента/ })).toBeNull();
  });
});

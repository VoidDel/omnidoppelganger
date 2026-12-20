import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { localizeBackendError } from "../lib/errorCode";
import { remoteBadgeLabel, remoteConnectionKey, remoteShortTag } from "../lib/remote";
import { makeMockSessionView, mockApiMethod } from "../test/mockApi";
import { PortForwardPopover } from "./PortForwardPopover";
import { RemoteModal } from "./RemoteModal";
import { SshAuthModal } from "./SshAuthModal";

describe("Remote helpers, error localization, and UI modals", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("computes canonical connection keys and badges across WSL, SSH, and Containers", () => {
    const wsl = { kind: "wsl" as const, distro: "Ubuntu-24.04", user: null };
    expect(remoteConnectionKey(wsl)).toBe("wsl://Ubuntu-24.04");
    expect(remoteBadgeLabel(wsl)).toBe("WSL: Ubuntu-24.04");
    expect(remoteShortTag(wsl)).toBe("WSL · Ubuntu-24.04");

    const ssh = { kind: "ssh" as const, destination: "dev@10.0.1.8", port: 2222 };
    expect(remoteConnectionKey(ssh)).toBe("ssh://dev@10.0.1.8:2222");
    expect(remoteBadgeLabel(ssh)).toBe("SSH: dev@10.0.1.8:2222");

    const ctr = {
      kind: "container" as const,
      container: "api-dev",
      runtime: "podman" as const,
      image: "rust:1.85",
      via_wsl: "Ubuntu",
    };
    expect(remoteConnectionKey(ctr)).toBe("podman+wsl:Ubuntu://api-dev");
    expect(remoteBadgeLabel(ctr)).toBe("Podman: api-dev (rust:1.85)");
    expect(remoteShortTag(ctr)).toBe("Podman · api-dev");
  });

  it("localizes all structured ERR_REMOTE_* codes across zh-CN, zh-plain, and en", () => {
    const codes = [
      "ERR_REMOTE_UNREACHABLE",
      "ERR_REMOTE_DISCONNECTED",
      "ERR_REMOTE_AUTH_FAILED",
      "ERR_REMOTE_BOOTSTRAP_FAILED",
      "ERR_REMOTE_TIMEOUT",
      "ERR_WSL_UNAVAILABLE",
      "ERR_CONTAINER_UNAVAILABLE",
    ];
    for (const code of codes) {
      const raw = `[${code}] connection detail`;
      const zh = localizeBackendError(raw, "zh-CN");
      const plain = localizeBackendError(raw, "zh-plain");
      const en = localizeBackendError(raw, "en");
      expect(zh).toContain("connection detail");
      expect(zh).not.toContain(code);
      expect(plain).toContain("connection detail");
      expect(en).toContain("connection detail");
      expect(/[\u4e00-\u9fff]/.test(en)).toBe(false);
    }
  });

  it("browses an SSH host directory and creates a remote session in RemoteModal", async () => {
    mockApiMethod("listRemoteProfiles", () => Promise.resolve([]));
    mockApiMethod("listWslDistros", () => Promise.resolve([]));
    mockApiMethod("listSshHosts", () =>
      Promise.resolve([{ alias: "gpu-box", hostname: "10.0.1.50", user: "alice", port: 22 }]),
    );
    const browseSpy = mockApiMethod("browseRemoteDir", () =>
      Promise.resolve({
        path: "/home/alice",
        parent: "/home",
        home: "/home/alice",
        entries: [{ name: "project-x", path: "/home/alice/project-x", is_dir: true }],
        has_devcontainer: false,
      }),
    );
    const createSpy = mockApiMethod("createSession", () =>
      Promise.resolve(
        makeMockSessionView({
          id: "sess-remote-1",
          workspace: "/home/alice",
          remote: { kind: "ssh", destination: "gpu-box", port: 22 },
        }),
      ),
    );

    const opened: string[] = [];
    render(
      <I18nProvider locale="en">
        <RemoteModal
          initialTab="ssh"
          connections={[]}
          onRefreshConnections={() => undefined}
          onOpenedSession={(sid) => opened.push(sid)}
          onClose={() => undefined}
        />
      </I18nProvider>,
    );

    const chip = await screen.findByText("gpu-box");
    fireEvent.click(chip);

    await waitFor(() => expect(browseSpy).toHaveBeenCalledTimes(1));
    await screen.findByText("project-x");

    const openBtn = screen.getByRole("button", { name: /Open Workspace Here/i });
    fireEvent.click(openBtn);

    await waitFor(() => expect(createSpy).toHaveBeenCalledWith("/home/alice", false, {
      kind: "ssh",
      destination: "gpu-box",
      port: 22,
    }));
    await waitFor(() => expect(opened).toEqual(["sess-remote-1"]));
  });

  it("submits password and host-key confirmation responses in SshAuthModal", async () => {
    const resolveSpy = mockApiMethod("resolveSshAuth", () => Promise.resolve(true));
    const resolved: string[] = [];

    const { rerender } = render(
      <I18nProvider locale="en">
        <SshAuthModal
          prompt={{ id: "p-secret", destination: "alice@10.0.1.50", prompt: "Password:", echo: false }}
          onResolved={(id) => resolved.push(id)}
        />
      </I18nProvider>,
    );

    const input = screen.getByPlaceholderText(/Enter password/i);
    fireEvent.change(input, { target: { value: "s3cr3t!" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(resolveSpy).toHaveBeenCalledWith("p-secret", { approved: true, value: "s3cr3t!" }));
    expect(resolved).toContain("p-secret");

    rerender(
      <I18nProvider locale="en">
        <SshAuthModal
          key="p-hostkey"
          prompt={{
            id: "p-hostkey",
            destination: "alice@10.0.1.50",
            prompt: "Are you sure you want to continue connecting (yes/no/[fingerprint])?",
            echo: true,
          }}
          onResolved={(id) => resolved.push(id)}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Approve & Continue/i }));
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledWith("p-hostkey", { approved: true, value: "yes" }));
  });

  it("starts and stops TCP port forwards in PortForwardPopover", async () => {
    let items = [
      {
        id: "fwd-1",
        connection_key: "ssh://gpu-box",
        target_label: "SSH: gpu-box",
        local_port: 13000,
        remote_host: "127.0.0.1",
        remote_port: 3000,
      },
    ];
    mockApiMethod("listPortForwards", () => Promise.resolve(items));
    const startSpy = mockApiMethod("startPortForward", () => {
      const created = {
        id: "fwd-2",
        connection_key: "ssh://gpu-box",
        target_label: "SSH: gpu-box",
        local_port: 8080,
        remote_host: "127.0.0.1",
        remote_port: 8080,
      };
      items = [...items, created];
      return Promise.resolve(created);
    });
    const stopSpy = mockApiMethod("stopPortForward", (id) => {
      items = items.filter((f) => f.id !== id);
      return Promise.resolve(true);
    });

    render(
      <I18nProvider locale="en">
        <PortForwardPopover target={{ kind: "ssh", destination: "gpu-box" }} onError={() => undefined} />
      </I18nProvider>,
    );

    const toggle = await screen.findByTitle(/Port Forwarding/i);
    fireEvent.click(toggle);

    await screen.findByText("127.0.0.1:13000 → 127.0.0.1:3000");
    fireEvent.change(screen.getByLabelText(/Remote port/i), { target: { value: "8080" } });
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));

    await waitFor(() => expect(startSpy).toHaveBeenCalled());
    await screen.findByText("127.0.0.1:8080 → 127.0.0.1:8080");

    fireEvent.click(screen.getByLabelText("Stop forwarding port 13000"));
    await waitFor(() => expect(stopSpy).toHaveBeenCalledWith("fwd-1"));
  });
});

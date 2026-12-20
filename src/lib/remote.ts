import type { RemoteTarget } from "./types";

/** Detect whether the frontend is running on a Windows desktop host (where WSL is supported). */
export function isWindowsHost(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = `${navigator.userAgent ?? ""} ${navigator.platform ?? ""}`;
  return /\bWin/i.test(ua);
}

/** Canonical connection key matching Rust `RemoteTarget::connection_key()`. */
export function remoteConnectionKey(target: RemoteTarget): string {
  switch (target.kind) {
    case "wsl": {
      const user = target.user?.trim();
      return user ? `wsl://${user}@${target.distro.trim()}` : `wsl://${target.distro.trim()}`;
    }
    case "ssh": {
      const dest = target.destination.trim();
      return target.port ? `ssh://${dest}:${target.port}` : `ssh://${dest}`;
    }
    case "container": {
      const prog = target.runtime === "podman" ? "podman" : "docker";
      let hostPrefix = "";
      if (target.via_wsl?.trim()) {
        hostPrefix = `+wsl:${target.via_wsl.trim()}`;
      } else if (target.via_ssh?.trim()) {
        hostPrefix = `+ssh:${target.via_ssh.trim()}`;
      }
      const user = target.user?.trim();
      return user
        ? `${prog}${hostPrefix}://${user}@${target.container.trim()}`
        : `${prog}${hostPrefix}://${target.container.trim()}`;
    }
    case "loopback":
      return `loopback://${target.label.trim()}`;
  }
}

/** Human-readable badge matching Rust `RemoteTarget::badge_label()`. */
export function remoteBadgeLabel(target: RemoteTarget): string {
  switch (target.kind) {
    case "wsl": {
      const user = target.user?.trim();
      return user ? `WSL: ${user}@${target.distro.trim()}` : `WSL: ${target.distro.trim()}`;
    }
    case "ssh": {
      const dest = target.destination.trim();
      return target.port && target.port !== 22 ? `SSH: ${dest}:${target.port}` : `SSH: ${dest}`;
    }
    case "container": {
      const label = target.runtime === "podman" ? "Podman" : "Docker";
      const img = target.image?.trim();
      return img ? `${label}: ${target.container.trim()} (${img})` : `${label}: ${target.container.trim()}`;
    }
    case "loopback":
      return `Remote: ${target.label.trim()}`;
  }
}

/** Compact tag for tight sidebar chips (`WSL`, `SSH`, `Docker`, `Podman`). */
export function remoteShortTag(target: RemoteTarget): string {
  switch (target.kind) {
    case "wsl":
      return `WSL · ${target.distro.trim()}`;
    case "ssh":
      return `SSH · ${target.destination.trim()}`;
    case "container":
      return `${target.runtime === "podman" ? "Podman" : "Docker"} · ${target.container.trim()}`;
    case "loopback":
      return `Remote · ${target.label.trim()}`;
  }
}

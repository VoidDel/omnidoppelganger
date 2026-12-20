//! Remote `odg` binary resolution, host-side GitHub Release archive caching with SHA-256
//! verification, and POSIX `/bin/sh` bootstrap scripts compatible with BusyBox/Alpine/Debian/macOS.

use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::fsutil::{ensure_private_dir, write_private_atomically};

pub const DEFAULT_RELEASE_DOWNLOAD_BASE: &str = "https://github.com/VoidDel/omnidoppelganger/releases/download";

/// Map `(uname -s, uname -m)` output into prioritized Rust CLI release target triples
/// (preferring static `musl` builds on Linux so Alpine containers and older glibc hosts both run zero-dep).
pub fn candidate_rust_targets(os_raw: &str, arch_raw: &str) -> Result<Vec<&'static str>, String> {
    let os = os_raw.trim().to_ascii_lowercase();
    let arch = arch_raw.trim().to_ascii_lowercase();
    match (os.as_str(), arch.as_str()) {
        ("linux", "x86_64" | "amd64") => Ok(vec!["x86_64-unknown-linux-musl", "x86_64-unknown-linux-gnu"]),
        ("linux", "aarch64" | "arm64") => Ok(vec!["aarch64-unknown-linux-musl", "aarch64-unknown-linux-gnu"]),
        ("darwin", "arm64" | "aarch64") => Ok(vec!["aarch64-apple-darwin"]),
        ("darwin", "x86_64" | "amd64") => Ok(vec!["x86_64-apple-darwin"]),
        _ => Err(format!("暂不支持的远端架构：{os_raw} / {arch_raw}")),
    }
}

pub fn hex_sha256(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Parse `SHA256SUMS.txt` lines (`<64-hex>  <filename>` or `<64-hex> *<filename>`) for `asset_name`.
pub fn parse_sha256sums(sums_text: &str, asset_name: &str) -> Option<String> {
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let file = parts.next()?.trim_start_matches('*');
        let base = Path::new(file).file_name().and_then(|n| n.to_str()).unwrap_or(file);
        if base == asset_name && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// Download (via the desktop host's network & system proxy) and cache `odg-cli-v<version>-<target>.tar.gz`
/// under `cache_dir`, verifying its SHA-256 against the release's `SHA256SUMS.txt`.
pub async fn fetch_cached_cli_archive(
    cache_dir: &Path,
    version: &str,
    candidates: &[&str],
) -> Result<(PathBuf, String), String> {
    let clean_ver = version.trim().trim_start_matches(['v', 'V']);
    ensure_private_dir(cache_dir).map_err(|e| format!("无法创建远端服务端缓存目录：{e}"))?;

    for &target in candidates {
        let asset = format!("odg-cli-v{clean_ver}-{target}.tar.gz");
        let cached = cache_dir.join(&asset);
        if cached.is_file() && std::fs::metadata(&cached).is_ok_and(|m| m.len() > 1024) {
            return Ok((cached, target.to_string()));
        }
    }

    let base_url = std::env::var("ODG_REMOTE_RELEASE_BASE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_RELEASE_DOWNLOAD_BASE.to_string());
    let base_url = base_url.trim_end_matches('/');

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("无法初始化下载客户端：{e}"))?;

    let sums_url = format!("{base_url}/v{clean_ver}/SHA256SUMS.txt");
    let sums_text = client
        .get(&sums_url)
        .header("User-Agent", format!("OmniDoppelganger/{clean_ver}"))
        .send()
        .await
        .map_err(|e| format!("无法获取 v{clean_ver} 远端校验清单（{sums_url}）：{e}"))?
        .error_for_status()
        .map_err(|e| format!("远端发布版本 v{clean_ver} 校验清单不可用：{e}"))?
        .text()
        .await
        .map_err(|e| format!("读取 SHA256SUMS.txt 失败：{e}"))?;

    let mut last_err = String::new();
    for &target in candidates {
        let asset = format!("odg-cli-v{clean_ver}-{target}.tar.gz");
        let Some(expected_sha) = parse_sha256sums(&sums_text, &asset) else {
            last_err = format!("SHA256SUMS.txt 未包含产物 {asset}");
            continue;
        };
        let asset_url = format!("{base_url}/v{clean_ver}/{asset}");
        let resp = match client
            .get(&asset_url)
            .header("User-Agent", format!("OmniDoppelganger/{clean_ver}"))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                last_err = format!("下载 {asset} 返回 HTTP {}", r.status().as_u16());
                continue;
            }
            Err(e) => {
                last_err = format!("下载 {asset} 网络错误：{e}");
                continue;
            }
        };
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("接收 {asset} 数据流失败：{e}"))?;
        let actual_sha = hex_sha256(&bytes);
        if actual_sha != expected_sha {
            return Err(format!(
                "[ERR_UPDATE_SIGNATURE] 远端服务端压缩包 {asset} SHA-256 校验不匹配（期望 {expected_sha}，实际 {actual_sha}）。"
            ));
        }
        let dest = cache_dir.join(&asset);
        write_private_atomically(&dest, &bytes).map_err(|e| format!("写入本地缓存 {asset} 失败：{e}"))?;
        return Ok((dest, target.to_string()));
    }

    Err(format!(
        "[ERR_REMOTE_BOOTSTRAP_FAILED] 未能获取匹配 v{clean_ver} 的远端 odg 服务端包：{last_err}"
    ))
}

/// POSIX `/bin/sh` probe script checking OS, CPU arch, and whether an exact-version `odg` binary
/// supporting `odg serve` is already present under `$HOME/.odg/server`, `/tmp/.odg-server`, or `$PATH`.
pub fn posix_probe_script(version: &str) -> String {
    let clean_ver = version.trim().trim_start_matches(['v', 'V']);
    let expected = format!("odg {clean_ver}");
    format!(
        r#"set -e
OS="$(uname -s 2>/dev/null || echo unknown)"
ARCH="$(uname -m 2>/dev/null || echo unknown)"
valid_odg() {{
  [ -n "$1" ] && [ -x "$1" ] || return 1
  case "$1" in
    *.exe|/mnt/[a-zA-Z]/*) return 1 ;;
  esac
  [ "$("$1" --version 2>/dev/null || true)" = "{expected}" ] || return 1
  case "$("$1" --help 2>/dev/null || true)" in
    *"odg serve"*) return 0 ;;
    *) return 1 ;;
  esac
}}
BASE="${{HOME:-/tmp}}/.odg/server"
BIN="$BASE/v{clean_ver}-$ARCH/odg"
if valid_odg "$BIN"; then
  printf 'ODG_PROBE|%s|%s|%s\n' "$OS" "$ARCH" "$BIN"
  exit 0
fi
TMP_BIN="/tmp/.odg-server/v{clean_ver}-$ARCH/odg"
if valid_odg "$TMP_BIN"; then
  printf 'ODG_PROBE|%s|%s|%s\n' "$OS" "$ARCH" "$TMP_BIN"
  exit 0
fi
SYS_BIN="$(command -v odg 2>/dev/null || true)"
if valid_odg "$SYS_BIN"; then
  printf 'ODG_PROBE|%s|%s|%s\n' "$OS" "$ARCH" "$SYS_BIN"
  exit 0
fi
printf 'ODG_PROBE|%s|%s|MISSING\n' "$OS" "$ARCH"
"#
    )
}

/// POSIX `/bin/sh` script receiving a `.tar.gz` archive (or raw binary when `is_raw_bin` is true)
/// on `stdin`, verifying exact version + `odg serve` capability, atomically installing `odg` with
/// mode `0755` into `$HOME/.odg/server/v<ver>-<arch>/odg` (falling back to `/tmp/.odg-server/...`
/// on read-only container `$HOME`), and printing its path.
pub fn posix_install_stdin_script(version: &str, arch: &str, is_raw_bin: bool) -> String {
    let clean_ver = version.trim().trim_start_matches(['v', 'V']);
    let expected = format!("odg {clean_ver}");
    let safe_arch: String = arch
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let unpack = if is_raw_bin {
        r#"cat > "$STAGE/odg""#
    } else {
        r#"tar -xzf - -C "$STAGE" odg"#
    };
    format!(
        r#"set -e
ROOT="${{HOME:-/tmp}}/.odg/server"
if ! mkdir -p "$ROOT" 2>/dev/null || [ -L "$ROOT" ]; then
  ROOT="/tmp/.odg-server"
  mkdir -p "$ROOT"
fi
chmod 700 "$ROOT" 2>/dev/null || true
DEST_DIR="$ROOT/v{clean_ver}-{safe_arch}"
mkdir -p "$DEST_DIR"
STAGE="$DEST_DIR/.stage.$$"
mkdir -p "$STAGE"
trap 'rm -rf "$STAGE"' EXIT
{unpack}
chmod 755 "$STAGE/odg"
if [ "$("$STAGE/odg" --version 2>/dev/null || true)" != "{expected}" ]; then
  echo "ODG_INCOMPATIBLE_ARCHIVE: version mismatch (expected {expected})" >&2
  exit 42
fi
case "$("$STAGE/odg" --help 2>/dev/null || true)" in
  *"odg serve"*) ;;
  *)
    echo "ODG_INCOMPATIBLE_ARCHIVE: binary lacks 'odg serve' subcommand" >&2
    exit 42
    ;;
esac
mv -f "$STAGE/odg" "$DEST_DIR/odg"
rm -rf "$STAGE"
trap - EXIT
printf 'ODG_INSTALLED|%s\n' "$DEST_DIR/odg"
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_linux_and_darwin_uname_to_prioritized_targets() {
        assert_eq!(
            candidate_rust_targets("Linux", "x86_64").unwrap(),
            vec!["x86_64-unknown-linux-musl", "x86_64-unknown-linux-gnu"]
        );
        assert_eq!(
            candidate_rust_targets("Linux", "aarch64").unwrap(),
            vec!["aarch64-unknown-linux-musl", "aarch64-unknown-linux-gnu"]
        );
        assert_eq!(
            candidate_rust_targets("Darwin", "arm64").unwrap(),
            vec!["aarch64-apple-darwin"]
        );
    }

    #[test]
    fn parses_sha256sums_entries() {
        let sums = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  artifacts/odg-cli-v0.8.14-x86_64-unknown-linux-musl.tar.gz\n";
        assert_eq!(
            parse_sha256sums(sums, "odg-cli-v0.8.14-x86_64-unknown-linux-musl.tar.gz").as_deref(),
            Some("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        );
    }

    #[test]
    fn probe_and_install_scripts_verify_odg_serve_capability_and_reject_wsl_interop() {
        let probe = posix_probe_script("0.8.14");
        assert!(probe.contains("odg 0.8.14"));
        assert!(probe.contains(r#"*"odg serve"*)"#));
        assert!(probe.contains("*.exe|/mnt/[a-zA-Z]/*"));

        let install = posix_install_stdin_script("0.8.14", "x86_64", true);
        assert!(install.contains(r#"cat > "$STAGE/odg""#));
        assert!(install.contains("ODG_INCOMPATIBLE_ARCHIVE"));
        assert!(install.contains(r#"*"odg serve"*)"#));
    }
}

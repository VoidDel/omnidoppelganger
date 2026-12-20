//! Remote execution plane primitives: target descriptors, discovery parsers,
//! full-duplex multiplexed NDJSON RPC, TCP port tunneling, `SSH_ASKPASS` broker,
//! binary bootstrapper, headless `odg serve` daemon, and Host LLM / Tool bridges.

pub mod askpass;
pub mod bootstrap;
pub mod llm_bridge;
pub mod rpc;
pub mod server;
pub mod types;

pub use askpass::{
    ENV_ASKPASS_ADDR, ENV_ASKPASS_DEST, ENV_ASKPASS_MODE, ENV_ASKPASS_TOKEN, SshAskpassBroker,
    maybe_run_askpass_helper, maybe_run_askpass_helper as maybe_run_askpass_client_from_env,
};
pub use bootstrap::{
    DEFAULT_RELEASE_DOWNLOAD_BASE, candidate_rust_targets, fetch_cached_cli_archive, hex_sha256, parse_sha256sums,
    posix_install_stdin_script, posix_probe_script,
};
pub use llm_bridge::{
    HostBridgedLlm, HostStreamHub, HostToolBridge, RpcHostToolBridge, WireToolOutput, serialize_painted,
};
pub use rpc::{
    BoxFuture, ODG_RPC_READY_PREFIX, PROTOCOL_VERSION, PortTunnelManager, RemoteTunnelEndpoints, RpcFrame, RpcHandler,
    RpcPeer, decode_base64, encode_base64,
};
pub use server::{
    RemoteEnsureOpenResult, RemoteServer, RemoteSessionMeta, RemoteSessionSnapshot, serve_stdio, serve_stream,
};
pub use types::{
    ContainerInfo, ContainerRuntime, DevContainerConfig, PortForwardInfo, RemoteBrowseView, RemoteConnectionStatus,
    RemoteDirEntry, RemoteReadyBanner, RemoteTarget, ServerConfigureParams, SshAuthPrompt, SshAuthResponse,
    SshHostEntry, SyncedFile, WslDistroInfo, decode_wsl_output, normalize_posix_path, parse_container_ps_output,
    parse_devcontainer_config, parse_ssh_config, parse_wsl_list_verbose, parse_wsl_unc_path, strip_jsonc,
    to_wsl_unc_path,
};

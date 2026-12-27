//! Universal Agent Client Protocol (ACP) client, permission bridge, and agent registry (`WS-1`).

pub mod client;
pub mod permissions;
pub mod protocol;
pub mod registry;

pub use client::{
    AcpSink, AcpTurnParams, ERR_ACP_HANDSHAKE_FAILED, ERR_ACP_PROTOCOL, ERR_ACP_SPAWN_FAILED, ERR_ACP_TIMEOUT,
    build_acp_command, run_turn, run_turn_over_stream, test_agent_connection, test_handshake_over_stream,
};
pub use permissions::{PermissionDecision, evaluate_permission, map_decision_to_option};
pub use protocol::{
    AgentCapabilities, AgentInfo, IncomingMessage, NormalizedUpdate, PermissionOption, PermissionRequest, RpcFramer,
};
pub use registry::{
    ACP_PROVIDER_PREFIX, AcpAgentConfig, AcpAgentStatus, acp_agent_id, acp_provider_id, find_agent, is_acp_provider,
    list_agents_status, load_custom_agents, remove_agent, resolve_command_on_path, save_agent, validate_agent_id,
};

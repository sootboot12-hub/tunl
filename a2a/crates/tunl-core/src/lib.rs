pub mod models;
pub mod safety;

pub use models::*;
pub use safety::{
    check_files, compute_candidate_conflicts, compute_files_sha256, compute_peer_conflicts,
    detect_mentioned_peer, normalize_path_list, normalize_path_pattern, normalize_rel_path,
    paths_overlap, wrap_untrusted_envelope, SafetyLimits, SafetyReport,
};

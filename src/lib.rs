//! Varys Canvas: Excalidraw boards in folders, canvases and pages, kept as plain files with local
//! git history, served on 127.0.0.1 and drawn on by agents through the same binary.
pub mod cli;
pub mod git;
pub mod headless;
pub mod server;
pub mod store;
pub mod watch;

//! Varys Canvas: Excalidraw boards and Markdown notes in folders, kept as plain files with local
//! git history, served on 127.0.0.1 and drawn on by agents through the same binary.
pub mod cli;
pub mod git;
pub mod headless;
pub mod search;
pub mod server;
pub mod space;
pub mod store;
pub mod varys;
pub mod watch;

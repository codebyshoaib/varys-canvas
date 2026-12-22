fn main() {
    match vcanvas::cli::main() {
        Ok(code) => std::process::exit(code),
        Err(e) => {
            eprintln!("vcanvas: {e:#}");
            std::process::exit(1);
        }
    }
}

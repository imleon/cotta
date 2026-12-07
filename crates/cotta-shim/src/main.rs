//! The standalone `cotta-shim` that the TS daemon's releases ship (bin/cotta-shim). The Rust daemon runs the same code
//! as `cotta shim`.
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    cotta_shim::main_with(&args)
}
